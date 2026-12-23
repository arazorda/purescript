-- | Lazy imports. A value of @import lazy M as A@ becomes a private foreign
-- import that loads M with JavaScript's @import()@, so bundlers can move M
-- into a file of its own.
module Language.PureScript.Make.Lazy
  ( LazyValue
  , lowerLazyImports
  , lazyNames
  , resolveLazyImports
  , warnStaticUses
  ) where

import Prelude

import Control.Monad (when)
import Control.Monad.Error.Class (MonadError(..))
import Control.Monad.State.Strict (modify, runState)
import Control.Monad.Writer.Class (MonadWriter(..))
import Control.Monad.Writer.Strict (execWriter)
import Data.Foldable (for_, traverse_)
import Data.Map qualified as M
import Data.Set qualified as S
import Data.Text (Text)
import Data.Text qualified as T
import Language.PureScript.AST
import Language.PureScript.CodeGen.JS.Common (isValidJsIdentifier)
import Language.PureScript.CoreFn qualified as CF
import Language.PureScript.CoreFn.Traversals (traverseCoreFn)
import Language.PureScript.Crash (internalError)
import Language.PureScript.Environment (Environment(..))
import Language.PureScript.Errors (MultipleErrors, SimpleErrorMessage(..), errorMessage', parU)
import Language.PureScript.Linter.Imports (UsedImports)
import Language.PureScript.Make.Npm (checkBoundaryTypes, effectType, promiseType, supportImports)
import Language.PureScript.Names (Ident(..), ModuleName(..), Name(..), Qualified(..), QualifiedBy(..), pattern ByNullSourcePos, runIdent, runModuleName)
import Language.PureScript.Sugar.Names.Env (Exports(..))
import Language.PureScript.Types (Type(..), srcTypeApp, srcTypeVar)

data LazyValue = LazyValue
  { site :: SourceSpan
  , from :: ModuleName
  , alias :: ModuleName
  , value :: Ident
  , binding :: Ident
  }

-- | Replace every value of a lazy import by its loader. Types stay in scope
-- through the alias, since they have no JavaScript.
lowerLazyImports :: Module -> (Module, [LazyValue])
lowerLazyImports m@(Module ss comments mn ds exps)
  | M.null modules = (m, [])
  | otherwise = (Module ss comments mn (map placeholder values <> map eager lowered) exps, values)
  where
  modules = M.fromList [(alias, from) | ImportDeclaration _ from LazyImport (Just alias) <- ds]
  (lowered, M.elems -> values) = runState (traverse lower ds) M.empty
  (lower, _, _) = everywhereOnValuesM pure reference pure

  reference (Var site (Qualified (ByModuleName alias) value)) | Just from <- M.lookup alias modules = do
    -- '$' cannot occur in a source identifier, nor '_' in a module name.
    let binding = Ident $ "$load_" <> T.replace "." "_" (runModuleName alias) <> "_" <> runIdent value
    modify $ M.insertWith (\_ first -> first) binding LazyValue{..}
    pure $ Var site (Qualified ByNullSourcePos binding)
  reference expr = pure expr

  eager (ImportDeclaration ann from LazyImport alias) = ImportDeclaration ann from Implicit alias
  eager d = d

  placeholder v = ExternDeclaration (v.site, []) v.binding (srcTypeVar "unresolved") LazyLoader

lazyNames :: [LazyValue] -> M.Map Ident Ident
lazyNames values = M.fromList [(v.binding, Ident $ runModuleName v.alias <> "." <> runIdent v.value) | v <- values]

-- | Give each loader its type, after name resolution. Returns the module with
-- the loaders to emit, the imports they need, and the boundary modules used.
resolveLazyImports
  :: MonadError MultipleErrors m
  => M.Map ModuleName Exports -> Environment -> [LazyValue] -> Module -> m (Module, Maybe Text, UsedImports, S.Set ModuleName)
resolveLazyImports _ _ [] m = pure (m, Nothing, M.empty, S.empty)
resolveLazyImports exports env values (Module ss comments mn ds exps) = do
  types <- M.fromList <$> parU values (\v -> do
    ty <- loaderType v
    checkBoundaryTypes env v.site (srcTypeApp effectType (srcTypeApp promiseType (srcTypeVar "a"))) []
    pure (v.binding, ty))
  let typed (ExternDeclaration ann name _ LazyLoader) = ExternDeclaration ann name (types M.! name) LazyLoader
      typed d = d
      used = M.fromListWith (<>) [(v.from, [Qualified (ByModuleName v.alias) (IdentName v.value)]) | v <- values]
      boundary = S.fromList [ModuleName "Effect", ModuleName "Control.Promise"]
  pure (Module ss comments mn (map typed ds) (filter visible <$> exps), Just (foldMap loader values), M.unionWith (<>) used (supportImports boundary ds), boundary)
  where
  -- A module without an export list exports every declaration.
  visible = \case
    ValueRef _ name -> notElem name (map binding values)
    _ -> True

  loader v = "export const " <> runIdent v.binding <> " = () => import(\"../" <> runModuleName v.from <> "/index.js\").then(m => m." <> runIdent v.value <> ");\n"

  loaderType v
    | not $ isValidJsIdentifier (runIdent v.value) = unsupported "its name is not a JavaScript identifier. Export it under another name."
    | otherwise = case M.lookup v.value . exportedValues =<< M.lookup v.from exports of
        Nothing -> throwError . errorMessage' v.site $ UnknownImport v.from (IdentName v.value)
        Just source -> case M.lookup (Qualified (ByModuleName (exportSourceDefinedIn source)) v.value) (names env) of
          Nothing -> internalError "resolveLazyImports: exported value has no type"
          Just (ty, _, _) -> ((v.site, []) <$) <$> promised ty
    where
    unsupported = throwError . errorMessage' v.site . UnsupportedLazyImport v.value

    -- Loading does not depend on type variables, so they can stay outside.
    promised (ForAll ann vis var kind ty scope) = (\ty' -> ForAll ann vis var kind ty' scope) <$> promised ty
    promised ConstrainedType{} = unsupported "its type has a constraint. Export a version with a concrete type."
    promised ty = pure $ srcTypeApp effectType (srcTypeApp promiseType ty)

-- | A module that is also imported by the generated JavaScript cannot load
-- separately. Types leave no trace in it, but constructors and instances do.
warnStaticUses :: MonadWriter MultipleErrors m => Module -> CF.Module CF.Ann -> m ()
warnStaticUses (Module _ _ _ ds _) corefn =
  for_ [(ss, from) | ImportDeclaration (ss, _) from LazyImport _ <- ds] $ \(ss, from) ->
    when (S.member from static) . tell . errorMessage' ss $ LazyImportNotSplit from
  where
  static = M.keysSet (CF.moduleReExports corefn) <> execWriter (traverse_ bind (CF.moduleDecls corefn))
  (bind, inExpr, inBinder, alternative) = traverseCoreFn bind expr binder alternative

  expr e = case e of
    CF.Var ann name -> e <$ uses ann name
    _ -> inExpr e
  binder b = case b of
    CF.ConstructorBinder ann _ name _ -> uses ann name *> inBinder b
    _ -> inBinder b

  uses (_, _, Just CF.IsNewtype) _ = pure ()
  uses _ (Qualified (ByModuleName from) _) = tell (S.singleton from)
  uses _ _ = pure ()
