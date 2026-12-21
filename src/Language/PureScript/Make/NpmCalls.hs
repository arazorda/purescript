-- | Lower each direct call to a distinct private FFI binding. The first pass
-- discovers argument types using ordinary PureScript inference. Only the
-- second pass, with concrete signatures from TypeScript, may reach codegen.
module Language.PureScript.Make.NpmCalls
  ( Call
  , CallQuery
  , Adapters(..)
  , lowerCalls
  , privateCalls
  , restoreCallNames
  , specializeCalls
  ) where

import Prelude

import Control.Monad (foldM, forM_, unless)
import Control.Monad.Error.Class (MonadError(..))
import Control.Monad.State.Strict (StateT, get, put, runStateT)
import Data.Map qualified as M
import Data.Maybe (fromMaybe)
import Data.Set qualified as S
import Data.Text (Text)
import Data.Text qualified as T
import Language.PureScript.AST
import Language.PureScript.Environment (Environment, function)
import Language.PureScript.Environment qualified as Env
import Language.PureScript.Errors (ErrorMessage(..), MultipleErrors, SimpleErrorMessage(..), errorMessage', onErrorMessages)
import Language.PureScript.Linter.Imports (UsedImports)
import Language.PureScript.Names (Ident(..), Name(..), ModuleName(..), ProperName(..), Qualified(..), QualifiedBy(..), pattern ByNullSourcePos, runModuleName)
import Language.PureScript.Types (SourceType, Type(TypeConstructor), everythingOnTypes, quantify, srcTypeApp, srcTypeConstructor, srcTypeVar)

data Call = Call
  { site :: SourceSpan
  , namespace :: ModuleName
  , specifier :: Text
  , member :: Ident
  , binding :: Ident
  , arity :: Int
  }

type CallQuery = (SourceSpan, Text, Ident, [Expr])

data Adapters = Adapters (S.Set Ident) Text

-- '$' cannot occur in a source identifier. Use the same indexes as the
-- worker, including for repeated calls to a single overloaded export.
lowerCalls :: MonadError MultipleErrors m => Module -> m (Module, [Call])
lowerCalls (Module ss comments mn ds exps) = do
  packages <- foldM addPackage M.empty ds
  let (lower, _, _) = everywhereOnValuesM pure (lowerExpr packages) pure
  (decls, (_, reversed)) <- runStateT (traverse lower ordinary) (0, [])
  let calls = reverse reversed
  pure (Module ss comments mn (map placeholder calls ++ decls) exps, calls)
  where
  ordinary = filter (\case NpmImportDeclaration{} -> False; _ -> True) ds
  qualifiers = S.fromList (mn : [fromMaybe name as | ImportDeclaration _ name _ as <- ds])

  addPackage packages (NpmImportDeclaration (pos, _) package alias)
    | S.member alias qualifiers || M.member alias packages =
        throwError $ errorMessage' pos $ NpmImportError $
          "Duplicate namespace " <> runModuleName alias <> ". Give each npm or PureScript import a distinct alias."
    | otherwise = pure (M.insert alias package packages)
  addPackage packages _ = pure packages

  placeholder call =
    let args = [srcTypeVar ("arg" <> T.pack (show i)) | i <- [1 .. call.arity]]
        ty = quantify (foldr function (srcTypeVar "result") args)
    in ExternDeclaration (call.site, []) call.binding ty Nothing

lowerExpr
  :: MonadError MultipleErrors m
  => M.Map ModuleName Text -> Expr -> StateT (Int, [Call]) m Expr
lowerExpr packages expr = case expr of
  NpmCall pos alias name args -> case M.lookup alias packages of
    Nothing -> throwError $ errorMessage' pos $ NpmImportError $
      "No npm import with alias " <> runModuleName alias <> "."
    Just package -> direct pos alias package name args
  -- A single parenthesized argument parses as ordinary left-associative
  -- application. In "g M.f(x)" recover "g (M.f(x))" only for an npm alias.
  App fn (PositionedValue end _ (Parens value))
    | (apply, Var pos (Qualified (ByModuleName alias) name)) <- callee fn
    , Just package <- M.lookup alias packages ->
        apply <$> direct (widenSourceSpan pos end) alias package name [value]
  _ -> pure expr
  where
  callee e = case unposition e of
    App outer f -> (App outer, unposition f)
    f -> (id, f)

  unposition (PositionedValue _ _ e) = unposition e
  unposition e = e

  direct pos alias package name args = do
    (i, calls) <- get
    let ident = Ident ("$npmCall" <> T.pack (show i))
    put (i + 1, Call pos alias package name ident (length args) : calls)
    pure $ foldl App (Var pos (Qualified ByNullSourcePos ident)) args

-- Name resolution needs to see each binding, but implicit exports must not
-- publish its provisional type or expose implementation details to clients.
privateCalls :: [Call] -> Module -> Module
privateCalls [] m = m
privateCalls calls (Module ss comments mn decls exps) =
  Module ss comments mn decls (filter visible <$> exps)
  where
  hidden = S.fromList (map binding calls)
  visible (ValueRef _ name) = S.notMember name hidden
  visible _ = True

-- | Show the source call in type errors, even after name resolution has
-- qualified its generated binding with the current module.
restoreCallNames :: [Call] -> MultipleErrors -> MultipleErrors
restoreCallNames [] = id
restoreCallNames calls = onErrorMessages $ \(ErrorMessage hints err) ->
  ErrorMessage (map restore hints) err
  where
  byName = M.fromList [(c.binding, c) | c <- calls]
  (_, rewrite, _) = everywhereOnValues id recover id
  recover (Var _ (Qualified _ name)) | Just c <- M.lookup name byName =
    NpmCall c.site c.namespace c.member []
  recover (App (NpmCall pos alias name args) arg) = NpmCall pos alias name (args ++ [arg])
  recover e = e

  restore (ErrorInExpression e) = ErrorInExpression (rewrite e)
  restore (ErrorCheckingAccessor e prop) = ErrorCheckingAccessor (rewrite e) prop
  restore (ErrorCheckingType e ty) = ErrorCheckingType (rewrite e) ty
  restore (ErrorInferringType e) = ErrorInferringType (rewrite e)
  restore (ErrorInApplication f ty a) = ErrorInApplication (rewrite f) ty (rewrite a)
  restore hint = hint

specializeCalls
  :: MonadError MultipleErrors m
  => Environment
  -> ([Declaration] -> [CallQuery] -> m ([SourceType], Text))
  -> [Call] -> Module -> Module -> m (Module, Adapters, UsedImports)
specializeCalls env resolve calls (Module ss comments mn decls exps) checked = do
  let wanted = M.fromList [(c.binding, c.arity) | c <- calls]
      (scan, _, _, _, _) = everythingOnValues M.union (const mempty)
        (matchApplication wanted) (const mempty) (const mempty) (const mempty)
      found = foldMap scan (getModuleDeclarations checked)
  queries <- traverse (query found) calls
  (results, js) <- resolve (getModuleDeclarations checked) queries
  unless (length results == length calls) $
    throwError $ errorMessage' ss $ NpmImportError "Wrong number of results from the npm checker."
  signatures <- sequence (zipWith3 signature calls queries results)
  let types = M.fromList signatures
      -- Generated signatures bypass name resolution. Account for the support
      -- types they introduce so the linter won't suggest removing their imports.
      needed = foldMap (everythingOnTypes S.union supportType . snd) signatures
      used = M.fromListWith (<>)
        [ (origin, [Qualified (maybe ByNullSourcePos ByModuleName alias) (TyName name)])
        | ImportDeclaration _ origin _ alias <- decls
        , (modName, name) <- S.toList needed
        , origin == modName
        ]
      replace (ExternDeclaration ann name _ _) | Just ty <- M.lookup name types =
        ExternDeclaration ann name ty Nothing
      replace d = d
  pure (Module ss comments mn (map replace decls) exps, Adapters (M.keysSet types) js, used)
  where
  query found c = case M.lookup c.binding found of
    Just args -> pure (c.site, c.specifier, c.member, args)
    Nothing -> throwError $ errorMessage' c.site $ NpmImportError "Could not recover the npm call arguments."

  supportType (TypeConstructor _ (Qualified (ByModuleName origin) name))
    | origin == ModuleName "Effect" || origin == ModuleName "JS.Npm" = S.singleton (origin, name)
  supportType _ = S.empty

  signature c (_, _, _, args) result = do
    argTypes <- traverse (argumentType c.site) args
    let effect = srcTypeConstructor (Qualified (ByModuleName (ModuleName "Effect")) (ProperName "Effect"))
        action = srcTypeApp effect result
    forM_ (everythingOnTypes S.union supportType action) $ \(origin, name) ->
      unless (M.member (Qualified (ByModuleName origin) name) (Env.types env)) $
        throwError $ errorMessage' c.site $ NpmImportError $
          if origin == ModuleName "Effect"
            then "Direct npm calls return Effect. Add import Effect (Effect) to this module."
            else "This call returns a promise or union. Include support/JS/Npm.purs and import JS.Npm (JSUnion, Promise)."
    pure (c.binding, foldr function action argTypes)

  argumentType _ (TypedValue _ _ ty) = pure ty
  argumentType pos (PositionedValue _ _ e) = argumentType pos e
  argumentType pos _ = throwError $ errorMessage' pos $ NpmImportError "Please annotate this npm argument."

-- Only take a complete application. Nested prefixes are visited too, as
-- are the type and position wrappers inserted by the checker.
matchApplication :: M.Map Ident Int -> Expr -> M.Map Ident [Expr]
matchApplication wanted = go []
  where
  go args (App f arg) = go (arg : args) f
  go args (TypedValue _ e _) = go args e
  go args (PositionedValue _ _ e) = go args e
  go args (Var _ (Qualified _ name)) | M.lookup name wanted == Just (length args) =
    M.singleton name args
  go _ _ = M.empty
