-- | Lower each direct call to a distinct private FFI binding. The first pass
-- discovers argument types using ordinary PureScript inference. Only the
-- second pass, with concrete signatures from TypeScript, may reach codegen.
module Language.PureScript.Make.NpmCalls
  ( Call
  , Adapters(..)
  , lowerCalls
  , linkCalls
  , filterCallWarnings
  , restoreCallNames
  , specializeCalls
  ) where

import Prelude

import Control.Monad (foldM, forM_, unless)
import Control.Monad.Error.Class (MonadError(..))
import Control.Monad.State.Strict (StateT, get, put, runStateT)
import Data.Map qualified as M
import Data.Maybe (fromMaybe, mapMaybe)
import Data.Set qualified as S
import Data.Text (Text)
import Data.Text qualified as T
import Language.PureScript.AST
import Language.PureScript.Environment (Environment, function, kindType)
import Language.PureScript.Environment qualified as Env
import Language.PureScript.Errors (ErrorMessage(..), MultipleErrors(..), SimpleErrorMessage(..), errorMessage', onErrorMessages)
import Language.PureScript.Make.Npm (CallBatch(..), CallResult(..), CallTarget(..), Reference(..), effectType, isOpaqueType, supportTypes)
import Language.PureScript.PSString (decodeString, mkString)
import Language.PureScript.Linter.Imports (UsedImports)
import Language.PureScript.Names (Ident(..), Name(..), ModuleName, Qualified(..), QualifiedBy(..), pattern ByNullSourcePos, runIdent, runModuleName)
import Language.PureScript.Types (Type(TypeConstructor), everythingOnTypes, quantify, srcTypeVar)

data Target = Package ModuleName Text | Method Ident Grouping
data Grouping = Standalone | AfterFunction

-- The key is the binder position assigned by PureScript name resolution,
-- so equally named variables in different scopes cannot share a handle.
type Bindings = M.Map (Qualified Ident) Ident

data Call = Call
  { site :: SourceSpan
  , target :: Target
  , member :: Ident
  , binding :: Ident
  , arity :: Int
  }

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
  NpmCall pos (NpmReceiver receiver) name args ->
    direct pos (Method receiver Standalone) name (Var pos (Qualified ByNullSourcePos receiver) : args)
  NpmCall pos (NpmAlias alias) name args -> case M.lookup alias packages of
    Nothing -> throwError $ errorMessage' pos $ NpmImportError $
      "No npm import with alias " <> runModuleName alias <> "."
    Just package -> direct pos (Package alias package) name args
  -- A single parenthesized argument parses as ordinary left-associative
  -- application. Group the call first, then undo that for ordinary fields.
  App fn (PositionedValue end _ (Parens value))
    | (apply, _, Var pos (Qualified (ByModuleName alias) name)) <- callee fn
    , Just package <- M.lookup alias packages ->
        apply <$> direct (widenSourceSpan pos end) (Package alias package) name [value]
    | not (M.null packages)
    , (apply, grouping, Accessor label receiver) <- callee fn
    , Var pos (Qualified ByNullSourcePos obj) <- unposition receiver
    , Just name <- decodeString label ->
        apply <$> direct (widenSourceSpan pos end) (Method obj grouping) (Ident name) [receiver, value]
  _ -> pure expr
  where
  callee e = case unposition e of
    App outer f -> (App outer, AfterFunction, unposition f)
    f -> (id, Standalone, f)

  unposition (PositionedValue _ _ e) = unposition e
  unposition e = e

  direct pos dest name args = do
    (i, calls) <- get
    let ident = callName i
    put (i + 1, Call pos dest name ident (length args) : calls)
    pure $ foldl App (Var pos (Qualified ByNullSourcePos ident)) args

callName :: Int -> Ident
callName = Ident . ("$npmCall" <>) . T.pack . show

-- Keep the connection between "value <- call" and the generated binding
-- before do notation becomes applications of bind and lambdas.
doBindings :: Module -> Bindings
doBindings = foldMap collect . getModuleDeclarations
  where
  (collect, _, _, _, _) = everythingOnValues M.union (const mempty) (const mempty)
    (const mempty) (const mempty) capture
  capture (DoNotationBind binder action)
    | Just (pos, name) <- variable binder
    , (Var _ (Qualified _ producer), _) <- application action =
        M.singleton (Qualified (BySourcePos (spanStart pos)) name) producer
  capture _ = M.empty

  variable (PositionedBinder _ _ b) = variable b
  variable (VarBinder pos name) = Just (pos, name)
  variable _ = Nothing

-- A one-argument method has the same syntax as applying a record field.
-- Only the resolved receiver determines which one the user wrote. Keep
-- ordinary applications intact and give the worker a dense list of sites.
linkCalls
  :: MonadError MultipleErrors m
  => [Call] -> Module -> Module -> m (Module, [Call], Bindings)
linkCalls [] _ m = pure (m, [], M.empty)
linkCalls candidates source (Module ss comments mn ds exps) = do
  let origins = doBindings source
      args = argumentsByName candidates ds
      enabled known c = case c.target of
        Package{} -> pure (S.insert c.binding known)
        Method receiver _
          | Just (obj : _) <- M.lookup c.binding args
          , (Var _ key, []) <- application obj
          , Just producer <- M.lookup key origins
          , S.member producer known -> pure (S.insert c.binding known)
          | c.arity == 2 -> pure known
          | otherwise -> throwError $ errorMessage' c.site $ NpmImportError $
              "Bind " <> runIdent receiver <> " from an npm call in a do block before calling this method."
  active <- foldM enabled S.empty candidates
  let kept = filter (\c -> S.member c.binding active) candidates
      mapping = M.fromList (zip (map binding kept) (map callName [0..]))
      calls = zipWith (\i c -> c { binding = callName i }) [0..] kept
      bound = M.mapMaybe (flip M.lookup mapping) origins
      dropped = M.fromList
        [ (c.binding, (grouping, mkString (runIdent c.member)))
        | c <- candidates, Method _ grouping <- [c.target], S.notMember c.binding active ]
      -- Rename only after restoring field applications, since the new names
      -- may coincide with an old, discarded placeholder.
      (restore, _, _) = everywhereOnValues id field id
      field (App (Var _ (Qualified _ name)) obj)
        | Just (Standalone, label) <- M.lookup name dropped = Accessor label obj
      -- Ordinary "g r.f(x)" means "(g r.f) x", even beside npm methods.
      field (App outer (App (App (Var _ (Qualified _ name)) obj) arg))
        | Just (AfterFunction, label) <- M.lookup name dropped = App (App outer (Accessor label obj)) arg
      field e = e
      (rename, _, _) = everywhereOnValues id renameVar id
      renameVar (Var pos (Qualified q name)) | Just new <- M.lookup name mapping =
        Var pos (Qualified q new)
      renameVar e = e
      update (ExternDeclaration ann name ty pkg)
        | M.member name dropped = Nothing
        | Just new <- M.lookup name mapping = Just (ExternDeclaration ann new ty pkg)
      update d | M.null dropped = Just d
               | otherwise = Just (rename (restore d))
      visible (ValueRef _ name) = not (M.member name mapping || M.member name dropped)
      visible _ = True
  pure (Module ss comments mn (mapMaybe update ds) (filter visible <$> exps), calls, bound)

-- The user cannot write the private name of an inferred opaque type. Do
-- not suggest an invalid signature. Exporting the type is still an error.
filterCallWarnings :: [Call] -> MultipleErrors -> MultipleErrors
filterCallWarnings [] errs = errs
filterCallWarnings _ (MultipleErrors warnings) = MultipleErrors (filter actionable warnings)
  where
  actionable (ErrorMessage _ (MissingTypeDeclaration _ ty)) =
    not (everythingOnTypes (||) opaque ty)
  actionable _ = True
  opaque (TypeConstructor _ (Qualified _ name)) = isOpaqueType name
  opaque _ = False

-- | Show the source call in type errors, even after name resolution has
-- qualified its generated binding with the current module.
restoreCallNames :: [Call] -> MultipleErrors -> MultipleErrors
restoreCallNames [] = id
restoreCallNames calls = onErrorMessages $ \(ErrorMessage hints err) ->
  ErrorMessage (map restore hints) (explain err)
  where
  explain (TransitiveExportError _ hidden) | any isOpaque hidden =
    NpmImportError "An opaque npm result is local to this module. Use it here and export the resulting data instead."
  explain e = e
  isOpaque (TypeRef _ name _) = isOpaqueType name
  isOpaque _ = False

  byName = M.fromList [(c.binding, c) | c <- calls]
  (_, rewrite, _) = everywhereOnValues id recover id
  recover (Var _ (Qualified _ name)) | Just c <- M.lookup name byName =
    case c.target of
      Package alias _ -> NpmCall c.site (NpmAlias alias) c.member []
      Method receiver _ -> NpmCall c.site (NpmReceiver receiver) c.member []
  -- The receiver is the first argument of the lowered call.
  recover (App call@(NpmCall _ (NpmReceiver receiver) _ []) (Var _ (Qualified _ obj))) | receiver == obj = call
  recover (App (NpmCall pos target name args) arg) = NpmCall pos target name (args ++ [arg])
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
  -> (CallBatch -> m ([CallResult], Text))
  -> [Call] -> Bindings -> Module -> Module -> m (Module, Adapters, UsedImports)
specializeCalls env resolve calls bound (Module ss comments mn decls exps) checked = do
  let found = argumentsByName calls (getModuleDeclarations checked)
  queries <- traverse (query found) calls
  (results, js) <- resolve (CallBatch (getModuleDeclarations checked) reference queries)
  let typed = zip calls results
  forM_ typed $ \(c, r) -> forM_ (support r.callType) $ \name ->
    unless (M.member name (Env.types env)) $
      throwError $ errorMessage' c.site $ NpmImportError $
        if name == effectType
          then "Direct npm calls return Effect. Add import Effect (Effect) to this module."
          else "This call returns a promise or union. Include support/JS/Npm.purs and import JS.Npm (JSUnion, Promise)."
  let types = M.fromList [ (c.binding, r.callType) | (c, r) <- typed ]
      -- Each opaque result belongs to a private nominal type. The compiler's
      -- transitive export check also catches escapes nested inside other types.
      opaque = [ ExternDataDeclaration (c.site, []) name kindType | (c, CallResult _ (Just name)) <- typed ]
      -- Generated signatures bypass name resolution. Account for the support
      -- types they introduce so the linter won't suggest removing their imports.
      used = M.fromListWith (<>)
        [ (origin, [Qualified (maybe ByNullSourcePos ByModuleName alias) (TyName name)])
        | ImportDeclaration _ origin _ alias <- decls
        , Qualified (ByModuleName modName) name <- S.toList (foldMap (support . callType) results)
        , origin == modName
        ]
      replace (ExternDeclaration ann name _ _) | Just ty <- M.lookup name types =
        ExternDeclaration ann name ty Nothing
      replace d = d
  pure (Module ss comments mn (opaque ++ map replace decls) exps, Adapters (M.keysSet types) js, used)
  where
  query found c = case (c.target, M.lookup c.binding found) of
    (Package _ specifier, Just args) -> pure (c.site, Export specifier, c.member, args)
    (Method _ _, Just (receiver : args)) -> pure (c.site, Receiver receiver, c.member, args)
    _ -> throwError $ errorMessage' c.site $ NpmImportError "Could not recover the npm call arguments."

  numbers = M.fromList [(c.binding, (i, c.arity)) | (i, c) <- zip [0 :: Int ..] calls]
  -- Only direct arguments and inline fields are edges. A general expression
  -- involving a handle must be type checked as an ordinary PureScript value.
  reference expr = case application expr of
    (Var _ key, []) | Just producer <- M.lookup key bound
                    , Just (i, _) <- M.lookup producer numbers -> Just (ValueOf i)
    (Var _ (Qualified _ name), args) | Just (i, n) <- M.lookup name numbers
                                     , length args == n -> Just (EffectOf i)
    _ -> Nothing

  support = everythingOnTypes S.union $ \case
    TypeConstructor _ name | name `elem` supportTypes -> S.singleton name
    _ -> S.empty

-- Only take complete applications, never intermediate curried prefixes.
argumentsByName :: [Call] -> [Declaration] -> M.Map Ident [Expr]
argumentsByName calls = foldMap scan
  where
  wanted = M.fromList [(c.binding, c.arity) | c <- calls]
  (scan, _, _, _, _) = everythingOnValues M.union (const mempty)
    match (const mempty) (const mempty) (const mempty)
  match expr = case application expr of
    (Var _ (Qualified _ name), args) | M.lookup name wanted == Just (length args) ->
      M.singleton name args
    _ -> M.empty

application :: Expr -> (Expr, [Expr])
application = go []
  where
  go args (App f arg) = go (arg : args) f
  go args (TypedValue _ e _) = go args e
  go args (PositionedValue _ _ e) = go args e
  go args (Parens e) = go args e
  go args e = (e, args)
