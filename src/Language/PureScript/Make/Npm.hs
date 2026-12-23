-- | Checked npm imports. A direct call becomes a private foreign import whose
-- arguments PureScript infers first. TypeScript infers the result from them,
-- and PureScript then checks the module against the concrete signatures.
-- See npm-interop/protocol.ts for the wire format.
module Language.PureScript.Make.Npm
  ( Call
  , NpmReply
  , lowerCalls
  , resolveNpm
  , memberNames
  , restoreNames
  , effectType
  , promiseType
  , supportImports
  , hasNpmImports
  , hasLazyImports
  , implicitBoundaryModules
  , checkBoundaryTypes
  ) where

import Prelude

import Control.Applicative ((<|>))
import Control.Monad (foldM, unless, zipWithM_)
import Control.Monad.Error.Class (MonadError(..))
import Control.Monad.State.Strict (StateT, runStateT, state)
import Data.Aeson ((.=), (.:), (.:?), (.!=))
import Data.Aeson qualified as A
import Data.Aeson.Types qualified as Aeson
import Data.Bifunctor (first)
import Data.Foldable (for_)
import Data.List (elemIndex)
import Data.Map qualified as M
import Data.Set qualified as S
import Data.Text (Text)
import Data.Text qualified as T
import Language.PureScript.AST
import Language.PureScript.Environment (Environment(..), NameKind(..), function, kindType, tyArray, tyBoolean, tyFunction, tyInt, tyNumber, tyRecord, tyString)
import Language.PureScript.Errors (ErrorMessage(..), MultipleErrors, SimpleErrorMessage(..), errorMessage', onErrorMessages, parU)
import Language.PureScript.Label (Label(..))
import Language.PureScript.Linter.Imports (UsedImports)
import Language.PureScript.Names (Ident(..), ModuleName(..), Name(..), ProperName(..), Qualified(..), QualifiedBy(..), pattern ByNullSourcePos, runIdent, runModuleName, runProperName)
import Language.PureScript.PSString (PSString, decodeString, mkString)
import Language.PureScript.Pretty.Types (prettyPrintType)
import Language.PureScript.Types (RowListItem(..), SourceType, Type(..), everythingOnTypes, everywhereOnTypes, isREmpty, quantify, rowFromList, rowToList, rowToSortedList, srcREmpty, srcRowListItem, srcTypeApp, srcTypeConstructor, srcTypeVar)

data Call = Call
  { site :: SourceSpan
  , target :: Target
  , member :: Ident
  , binding :: Ident
  , arity :: Int
  }

data Target = Package Text | PackageRead Text [Text] | Method Grouping

-- | Whether a method was the last argument of an application, as in @f r.m(x)@.
data Grouping = Standalone | AfterFunction

data NpmReply
  = Checked Text [CheckedCall]
  | Failed [(Int, Text)]

data Helper = EitherOut | EitherIn | MaybeOut | MaybeIn
  deriving (Eq, Ord, Show)

instance A.FromJSON Helper where
  parseJSON = A.withText "helper" $ \case
    "eitherOut" -> pure EitherOut
    "eitherIn" -> pure EitherIn
    "maybeOut" -> pure MaybeOut
    "maybeIn" -> pure MaybeIn
    other -> fail $ "unknown helper " <> T.unpack other

-- | The result, unless it is opaque, the inputs of every callback, and any
-- PureScript constructor/eliminator helpers the adapter expects.
data CheckedCall = CheckedCall (Maybe SourceType) [Maybe [SourceType]] [Helper]

instance A.FromJSON NpmReply where
  parseJSON = A.withObject "reply" $ \o -> o .: "tag" >>= \case
    "checked" -> Checked <$> o .: "js" <*> o .: "calls"
    "failed" -> Failed <$> (o .: "errors" >>= traverse (\e -> (,) <$> e .: "call" <*> e .: "message"))
    tag -> fail $ "unknown reply " <> tag

instance A.FromJSON CheckedCall where
  parseJSON = A.withObject "call" $ \o ->
    CheckedCall
      <$> (o .: "result" >>= result)
      <*> (o .: "callbacks" >>= traverse (traverse (traverse named)))
      <*> (o .:? "helpers" .!= [])
    where
    result o = o .: "tag" >>= \case
      "Opaque" -> pure Nothing
      tag -> Just <$> resultType tag o

resultType :: Text -> A.Object -> Aeson.Parser SourceType
resultType tag o = case tag of
  "Unit" -> pure unitType
  "Uint8Array" -> pure uint8ArrayType
  "Foreign" -> pure foreignType
  "maybe" -> srcTypeApp maybeType <$> (o .: "value" >>= nested)
  "array" -> srcTypeApp tyArray <$> (o .: "item" >>= nested)
  "promise" -> srcTypeApp promiseType <$> (o .: "value" >>= nested)
  "union" -> do
    (a, b) <- o .: "members"
    srcTypeApp . srcTypeApp eitherType <$> nested a <*> nested b
  "record" -> recordType <$> (o .: "fields" >>= traverse (traverse nested))
  _ -> named tag
  where
  nested inner = inner .: "tag" >>= (`resultType` inner)
  recordType fields = srcTypeApp tyRecord $
    rowFromList ([srcRowListItem (Label (mkString name)) ty | (name, ty) <- fields], srcREmpty)

named :: Text -> Aeson.Parser SourceType
named name = maybe (fail $ "unknown type " <> T.unpack name) pure $ lookup name [(n, ty) | (ty, n) <- primitives]

primitives :: [(SourceType, Text)]
primitives = [(tyInt, "Int"), (tyNumber, "Number"), (tyString, "String"), (tyBoolean, "Boolean")]

unitType, effectType, promiseType, eitherType, maybeType, foreignType, nullableType, arrayViewType, uint8Type, uint8ArrayType, uint8ArraySynonym :: SourceType
unitType = typeFrom "Data.Unit" "Unit"
effectType = typeFrom "Effect" "Effect"
promiseType = typeFrom "Control.Promise" "Promise"
eitherType = typeFrom "Data.Either" "Either"
maybeType = typeFrom "Data.Maybe" "Maybe"
foreignType = typeFrom "Foreign" "Foreign"
nullableType = typeFrom "Data.Nullable" "Nullable"
arrayViewType = typeFrom "Data.ArrayBuffer.Types" "ArrayView"
uint8Type = typeFrom "Data.ArrayBuffer.Types" "Uint8"
uint8ArrayType = srcTypeApp arrayViewType uint8Type
uint8ArraySynonym = typeFrom "Data.ArrayBuffer.Types" "Uint8Array"

typeFrom :: Text -> Text -> SourceType
typeFrom mn = srcTypeConstructor . Qualified (ByModuleName (ModuleName mn)) . ProperName

npmError :: SourceSpan -> Text -> MultipleErrors
npmError ss = errorMessage' ss . NpmImportError

boundaryPackages :: M.Map ModuleName Text
boundaryPackages = M.fromList
  [ (ModuleName "Effect", "effect")
  , (ModuleName "Data.Unit", "prelude")
  , (ModuleName "Control.Promise", "aff-promise")
  , (ModuleName "Data.Either", "either")
  , (ModuleName "Data.Maybe", "maybe")
  , (ModuleName "Data.Nullable", "nullable")
  , (ModuleName "Foreign", "foreign")
  , (ModuleName "Data.ArrayBuffer.Types", "arraybuffer-types")
  ]

npmBoundaryModules :: [ModuleName]
npmBoundaryModules = M.keys boundaryPackages

lazyBoundaryModules :: [ModuleName]
lazyBoundaryModules = [ModuleName "Effect", ModuleName "Control.Promise"]

hasNpmImports :: Module -> Bool
hasNpmImports (Module _ _ _ decls _) = any npm decls
  where
  npm (ExternDeclaration _ _ _ source) = source /= CompanionModule
  npm NpmImportDeclaration{} = True
  npm _ = False

hasLazyImports :: Module -> Bool
hasLazyImports (Module _ _ _ decls _) = any isLazy decls
  where
  isLazy (ImportDeclaration _ _ LazyImport _) = True
  isLazy _ = False

-- | Boundary modules that may be referenced by compiler-synthesized types or
-- runtime adapters for npm or lazy imports, filtered to those present in the
-- current compilation set. Never adds edges from a boundary module itself.
implicitBoundaryModules :: S.Set ModuleName -> Module -> [ModuleName]
implicitBoundaryModules available m@(Module _ _ mn _ _)
  | M.member mn boundaryPackages = []
  | otherwise =
      let needed = (if hasNpmImports m then npmBoundaryModules else [])
                <> (if hasLazyImports m then lazyBoundaryModules else [])
      in filter (`S.member` available) (S.toList (S.fromList needed))

referencedBoundaryModules :: SourceType -> S.Set ModuleName
referencedBoundaryModules = everythingOnTypes (<>) $ \case
  TypeConstructor _ (Qualified (ByModuleName mn) _) | M.member mn boundaryPackages -> S.singleton mn
  _ -> S.empty

helperModules :: [Helper] -> S.Set ModuleName
helperModules = S.fromList . map (\case
  EitherOut -> ModuleName "Data.Either"
  EitherIn -> ModuleName "Data.Either"
  MaybeOut -> ModuleName "Data.Maybe"
  MaybeIn -> ModuleName "Data.Maybe")

checkBoundaryTypes :: MonadError MultipleErrors m => Environment -> SourceSpan -> SourceType -> [Helper] -> m ()
checkBoundaryTypes env pos ty helpers = do
  let tyCtors = everythingOnTypes (<>) (\case
        TypeConstructor _ q@(Qualified (ByModuleName mn) name) | M.member mn boundaryPackages -> S.singleton (q, mn, runProperName name)
        _ -> S.empty) ty
  for_ tyCtors $ \(q, mn, name) ->
    unless (M.member q (types env)) $
      missing mn name
  for_ helpers $ \case
    EitherOut -> do
      checkCtor (ModuleName "Data.Either") "Left"
      checkCtor (ModuleName "Data.Either") "Right"
    EitherIn -> checkVal (ModuleName "Data.Either") "either"
    MaybeOut -> do
      checkCtor (ModuleName "Data.Maybe") "Nothing"
      checkCtor (ModuleName "Data.Maybe") "Just"
    MaybeIn -> checkVal (ModuleName "Data.Maybe") "maybe"
  where
  checkCtor mn name =
    unless (M.member (Qualified (ByModuleName mn) (ProperName name)) (dataConstructors env)) $
      missing mn name
  checkVal mn name =
    unless (M.member (Qualified (ByModuleName mn) (Ident name)) (names env)) $
      missing mn name
  missing mn name =
    let pkg = M.findWithDefault (runModuleName mn) mn boundaryPackages
    in throwError . npmError pos $
      "This call requires " <> runModuleName mn <> "." <> name <> " (from package '" <> pkg <> "'), which is not in your dependencies."

-- | Replace every direct call and qualified npm property read by its private
-- binding. '$' cannot occur in a source identifier.
lowerCalls :: MonadError MultipleErrors m => Module -> m (Module, [Call])
lowerCalls (Module ss comments mn ds exps) = do
  let packages = M.fromList [(alias, package) | NpmImportDeclaration _ package alias <- ds]
      (lowerDirect, _, _) = everywhereOnValuesM pure (lowerExpr packages) pure
      (lowerReads, _, _) = everywhereOnValuesTopDownM pure (lowerRead packages) pure
  (decls1, calls) <- runStateT (traverse lowerDirect [d | d <- ds, not (isImport d)]) []
  (decls2, allCalls) <- if M.null packages
    then pure (decls1, calls)
    else runStateT (traverse lowerReads decls1) calls
  let (newReads, oldCalls) = splitAt (length allCalls - length calls) allCalls
      ordered = reverse newReads <> reverse oldCalls
  pure (Module ss comments mn (map placeholder ordered <> decls2) exps, ordered)
  where
  isImport NpmImportDeclaration{} = True
  isImport _ = False

  placeholder c = ExternDeclaration (c.site, []) c.binding (signature (replicate c.arity Nothing) (srcTypeVar "result")) NpmAdapter

lowerRead :: MonadError MultipleErrors m => M.Map ModuleName Text -> Expr -> StateT [Call] m Expr
lowerRead packages expr = case npmAccess packages expr of
  Just (pos, package, name, rawPath) -> do
    path <- traverse (maybe (throwError $ npmError pos "A property name is not valid Unicode.") pure . decodeString) rawPath
    ident <- state $ \calls ->
      let binding = Ident $ "$npmCall" <> T.pack (show (length calls))
      in (binding, Call pos (PackageRead package path) name binding 0 : calls)
    pure $ case expr of
      PositionedValue p com _ -> PositionedValue p com (Var pos (Qualified ByNullSourcePos ident))
      _ -> Var pos (Qualified ByNullSourcePos ident)
  Nothing -> pure expr

npmAccess :: M.Map ModuleName Text -> Expr -> Maybe (SourceSpan, Text, Ident, [PSString])
npmAccess packages = go [] Nothing
  where
  go props endSpan = \case
    PositionedValue pos _ e -> go props (endSpan <|> Just pos) e
    Accessor label inner -> go (label : props) endSpan inner
    Var pos (Qualified (ByModuleName alias) name)
      | Just package <- M.lookup alias packages ->
          Just (maybe pos (widenSourceSpan pos) endSpan, package, name, props)
    _ -> Nothing

lowerExpr :: MonadError MultipleErrors m => M.Map ModuleName Text -> Expr -> StateT [Call] m Expr
lowerExpr packages expr = case expr of
  NpmCall pos (NpmAlias alias) name args -> case M.lookup alias packages of
    Just package -> direct pos (Package package) name args
    Nothing -> throwError . npmError pos $ "No npm import with alias " <> runModuleName alias <> "."
  NpmCall pos (NpmReceiver receiver) name args -> direct pos (Method Standalone) name (Var pos (Qualified ByNullSourcePos receiver) : args)
  -- A single argument parses as ordinary left-associative application, so
  -- f M.g(x) needs regrouping.
  App fn (PositionedValue end _ (Parens arg))
    | (apply, _, Var pos (Qualified (ByModuleName alias) name)) <- callee fn, Just package <- M.lookup alias packages ->
        apply <$> direct (widenSourceSpan pos end) (Package package) name [arg]
    | not (M.null packages), (apply, grouping, Accessor label receiver) <- callee fn
    , Var pos (Qualified ByNullSourcePos _) <- snd (strip receiver), Just name <- decodeString label ->
        apply <$> direct (widenSourceSpan pos end) (Method grouping) (Ident name) [receiver, arg]
  _ -> pure expr
  where
  callee e = case snd (strip e) of
    App outer f -> (App outer, AfterFunction, snd (strip f))
    f -> (id, Standalone, f)

  direct pos dest name args = state $ \calls ->
    let ident = Ident $ "$npmCall" <> T.pack (show (length calls))
    in (foldl App (Var pos (Qualified ByNullSourcePos ident)) args, Call pos dest name ident (length args) : calls)

-- | A curried signature. Arguments stay polymorphic because the first pass
-- already determined them, except for the inputs of callbacks.
signature :: [Maybe [SourceType]] -> SourceType -> SourceType
signature callbacks ret = quantify . foldr function ret $ zipWith argument' [0 :: Int ..] callbacks
  where
  argument' i inputs' =
    let var = srcTypeVar ("arg" <> T.pack (show i))
    in case inputs' of
      Nothing -> var
      Just [] -> function unitType var
      Just inputs -> foldr function var inputs

rawIdent :: Ident -> Ident
rawIdent name = Ident ("$raw_" <> runIdent name)

prependHelpers :: SourceSpan -> [Helper] -> SourceType -> SourceType
prependHelpers pos helpers = go
  where
  go (ForAll ann vis var kind ty scope) = ForAll ann vis var kind (go ty) scope
  go body = foldr (helperType pos) body helpers

helperType :: SourceSpan -> Helper -> SourceType -> SourceType
helperType pos helper rest = ((pos, []) <$) $ case helper of
  EitherOut ->
    let l = srcTypeVar "$l"
        r = srcTypeVar "$r"
        e = srcTypeApp (srcTypeApp eitherType l) r
    in function (quantify (function l e)) (function (quantify (function r e)) rest)
  EitherIn ->
    let l = srcTypeVar "$l"
        r = srcTypeVar "$r"
        c = srcTypeVar "$c"
        e = srcTypeApp (srcTypeApp eitherType l) r
    in function (quantify (function (function l c) (function (function r c) (function e c)))) rest
  MaybeOut ->
    let a = srcTypeVar "$a"
        mb = srcTypeApp maybeType a
    in function (quantify mb) (function (quantify (function a mb)) rest)
  MaybeIn ->
    let a = srcTypeVar "$a"
        b = srcTypeVar "$b"
        mb = srcTypeApp maybeType a
    in function (quantify (function b (function (function a b) (function mb b)))) rest

helperExprs :: SourceSpan -> Helper -> [Expr]
helperExprs pos = \case
  EitherOut ->
    [ Constructor pos (Qualified (ByModuleName (ModuleName "Data.Either")) (ProperName "Left"))
    , Constructor pos (Qualified (ByModuleName (ModuleName "Data.Either")) (ProperName "Right"))
    ]
  EitherIn ->
    [ Var pos (Qualified (ByModuleName (ModuleName "Data.Either")) (Ident "either")) ]
  MaybeOut ->
    [ Constructor pos (Qualified (ByModuleName (ModuleName "Data.Maybe")) (ProperName "Nothing"))
    , Constructor pos (Qualified (ByModuleName (ModuleName "Data.Maybe")) (ProperName "Just"))
    ]
  MaybeIn ->
    [ Var pos (Qualified (ByModuleName (ModuleName "Data.Maybe")) (Ident "maybe")) ]

wrapBinding :: ModuleName -> SourceAnn -> Ident -> SourceType -> [Helper] -> [Declaration]
wrapBinding _ ann name sig [] = [ExternDeclaration ann name sig NpmAdapter]
wrapBinding mn ann@(pos, _) name sig helpers =
  let raw = rawIdent name
      rawSig = prependHelpers pos helpers sig
      expr = foldl App (Var pos (Qualified (ByModuleName mn) raw)) (concatMap (helperExprs pos) helpers)
  in [ ExternDeclaration (pos, []) raw rawSig NpmAdapter
     , ValueDecl ann name Public [] [MkUnguarded (TypedValue True expr sig)]
     ]

-- | Check the npm imports and calls of a desugared module. Returns it with
-- concrete signatures, the adapters to emit, the imports they keep used, and
-- the boundary modules referenced by generated signatures and adapters.
resolveNpm
  :: MonadError MultipleErrors m
  => Environment
  -> (Module -> m Module)
  -> ([A.Value] -> m (Either Text NpmReply))
  -> [Call] -> Module -> m (Module, Maybe Text, UsedImports, S.Set ModuleName)
resolveNpm env infer check candidates desugared = do
  (m@(Module ss comments mn ds exps), calls, reference) <- linkCalls candidates desugared
  inferred <- if null calls then pure m else infer m
  let args = argumentsByName calls inferred
  direct <- parU calls $ \c -> (c.site,) <$> describe c.site (callRequest reference c (M.lookup c.binding args))
  imports <- parU [(pos, name, package, ty) | ExternDeclaration (pos, _) name ty (NpmPackage package) <- ds] $ \(pos, name, package, ty) -> do
    let (inputs, output) = unfoldFunction ty
    (declared, values) <- describe pos $ case output of
      TypeApp _ eff ret | eff == effectType -> (ret,) <$> traverse dataType inputs
      _ -> Left $ "Unsupported type " <> pretty ty <> ". An npm import must return Effect, such as Int -> Effect String."
    pure (declared, name, ty, (pos, request name name (package' package) values))
  case direct <> map (\(_, _, _, req) -> req) imports of
    [] -> pure (m, Nothing, M.empty, S.empty)
    sites@((pos, _) : _) -> check (map snd sites) >>= \case
      Left message -> throwError $ npmError pos message
      Right (Failed errors) -> throwError $ foldMap (\(i, message) -> npmError (fst (sites !! i)) message) errors
      Right (Checked js checked) -> do
        let (called, imported) = splitAt (length calls) checked
            (signatures, objects, callBoundary) = foldMap (uncurry (resolve mn)) (zip calls called)
            importEntries = M.fromList
              [ (name, (ty, helpers))
              | ((_, name, ty, _), CheckedCall _ _ helpers) <- zip imports imported
              ]
            importBoundary = foldMap (\((_, _, ty, _), CheckedCall _ _ helpers) ->
              referencedBoundaryModules ty <> helperModules helpers) (zip imports imported)
            usedBoundary = callBoundary <> importBoundary
        for_ (zip calls called) $ \(c, CheckedCall _ _ helpers) ->
          let (sig, _) = signatures M.! c.binding
          in checkBoundaryTypes env c.site sig helpers
        zipWithM_ (\entry@(_, _, ty, (impPos, _)) cc@(CheckedCall _ _ helpers) ->
          matches entry cc *> checkBoundaryTypes env impPos ty helpers) imports imported
        let concrete (ExternDeclaration ann name _ NpmAdapter) =
              let (sig, helpers) = signatures M.! name
              in wrapBinding mn ann name sig helpers
            concrete d@(ExternDeclaration ann name _ NpmPackage{}) =
              case M.lookup name importEntries of
                Just (ty, helpers@(_ : _)) -> wrapBinding mn ann name ty helpers
                _ -> [d]
            concrete d = [d]
        pure (Module ss comments mn (objects <> concatMap concrete ds) exps, Just js, supportImports usedBoundary ds, usedBoundary)
  where
  describe pos = either (throwError . npmError pos) pure

  matches (declared, _, _, (pos, _)) (CheckedCall actual _ _) = unless (fmap normalize actual == Just (normalize declared)) . throwError . npmError pos $
    "TypeScript infers " <> maybe "a library object" pretty actual <> " for the result, which is not " <> pretty declared <> "."

  normalize = everywhereOnTypes $ \case
    row@RCons{} -> rowFromList (rowToSortedList row)
    ty | ty == uint8ArraySynonym -> uint8ArrayType
    ty -> ty

  -- An opaque result has a private nominal type, so PureScript's own export
  -- check keeps it inside the module.
  resolve mn c (CheckedCall actual callbacks helpers) =
    let name = ProperName $ "$NpmObject" <> T.drop 8 (runIdent c.binding)
        object = (srcTypeConstructor (Qualified (ByModuleName mn) name), [ExternDataDeclaration (c.site, []) name kindType])
        (ret, objects) = maybe object (, []) actual
        receiver = case c.target of { Method _ -> [Nothing]; Package _ -> []; PackageRead _ _ -> [] }
        sig = (c.site, []) <$ signature (receiver <> callbacks) (srcTypeApp effectType ret)
        boundary = referencedBoundaryModules sig <> helperModules helpers
    in (M.singleton c.binding (sig, helpers), objects, boundary)

-- | Generated signatures bypass name resolution, so their types would look
-- like unused imports when a module explicitly imports them.
supportImports :: S.Set ModuleName -> [Declaration] -> UsedImports
supportImports usedBoundary decls = M.fromListWith (<>)
  [ (origin, [Qualified (maybe ByNullSourcePos ByModuleName alias) (TyName name)])
  | ImportDeclaration _ origin _ alias <- decls
  , S.member origin usedBoundary
  , TypeConstructor _ (Qualified (ByModuleName from) name) <-
      [effectType, unitType, promiseType, eitherType, maybeType, foreignType, nullableType, arrayViewType, uint8Type, uint8ArraySynonym]
  , origin == from
  ]

request :: Ident -> Ident -> A.Value -> [A.Value] -> A.Value
request name export from args = A.object ["binding" .= runIdent name, "member" .= runIdent export, "target" .= from, "args" .= args]

readRequest :: Ident -> Ident -> A.Value -> [Text] -> A.Value
readRequest name export from path = A.object
  ["kind" .= ("read" :: Text), "binding" .= runIdent name, "member" .= runIdent export, "path" .= path, "target" .= from]

package' :: Text -> A.Value
package' specifier = tagged "package" ["specifier" .= specifier]

tagged :: Text -> [Aeson.Pair] -> A.Value
tagged tag fields = A.object (("tag" .= tag) : fields)

-- | Name resolution tells the method of an npm value from the field of a
-- record with the same name. The latter becomes an ordinary application.
linkCalls :: MonadError MultipleErrors m => [Call] -> Module -> m (Module, [Call], Expr -> Maybe A.Value)
linkCalls candidates m@(Module ss comments mn ds exps) = do
  active <- foldM link S.empty candidates
  let calls = filter (\c -> S.member c.binding active) candidates
      fields = M.fromList [(c.binding, (grouping, mkString (runIdent c.member))) | c <- candidates, Method grouping <- [c.target], S.notMember c.binding active]
      (restore, _, _) = everywhereOnValues id (field fields) id
      kept (ExternDeclaration _ name _ NpmAdapter) = M.notMember name fields
      kept _ = True
      arities = M.fromList [(c.binding, c.arity) | c <- calls]
      -- Only a direct argument or inline field refers to a call. PureScript
      -- checks any other expression that mentions an npm value.
      reference expr = case application expr of
        (Var _ key, []) | Just call <- M.lookup key bound, M.member call arities -> Just $ tagged "result" ["call" .= runIdent call]
        (Var _ (Qualified _ name), args) | M.lookup name arities == Just (length args) -> Just $ tagged "effect" ["call" .= runIdent name]
        _ -> Nothing
  pure (Module ss comments mn (if M.null fields then ds else restore <$> filter kept ds) (filter visible <$> exps), calls, reference)
  where
  -- A module without an export list exports every declaration.
  visible = \case
    ValueRef _ name -> notElem name (map binding candidates)
    _ -> True

  bound = boundCalls ds
  applied = argumentsByName candidates m

  link known c = case c.target of
    Method _
      | Just (receiver : _) <- M.lookup c.binding applied, (Var _ key, []) <- application receiver
      , Just call <- M.lookup key bound, S.member call known -> pure $ S.insert c.binding known
      | c.arity == 2 -> pure known
      | otherwise -> throwError . npmError c.site $ "Bind the receiver of " <> runIdent c.member <> " from an npm call in a do block before calling this method."
    Package _ -> pure $ S.insert c.binding known
    PackageRead _ _ -> pure $ S.insert c.binding known

  field fields (App (Var _ (Qualified _ name)) receiver)
    | Just (Standalone, label) <- M.lookup name fields = Accessor label receiver
  field fields (App outer (App (App (Var _ (Qualified _ name)) receiver) arg))
    | Just (AfterFunction, label) <- M.lookup name fields = App (App outer (Accessor label receiver)) arg
  field _ e = e

-- | The call behind each variable of a statement @value <- call@.
boundCalls :: [Declaration] -> M.Map (Qualified Ident) Ident
boundCalls = foldMap collect
  where
  (collect, _, _, _, _) = everythingOnValues M.union (const mempty) bind (const mempty) (const mempty) (const mempty)
  bind (App (App (Var _ (Qualified _ (Ident "bind"))) action) (Abs (VarBinder pos name) _))
    | (Var _ (Qualified _ call), _) <- application action = M.singleton (Qualified (BySourcePos (spanStart pos)) name) call
  bind _ = mempty

-- | The arguments of every complete application of a call.
argumentsByName :: [Call] -> Module -> M.Map Ident [Expr]
argumentsByName calls = foldMap collect . getModuleDeclarations
  where
  arities = M.fromList [(c.binding, c.arity) | c <- calls]
  (collect, _, _, _, _) = everythingOnValues M.union (const mempty) complete (const mempty) (const mempty) (const mempty)
  complete expr = case application expr of
    (Var _ (Qualified _ name), args) | M.lookup name arities == Just (length args) -> M.singleton name args
    _ -> mempty

application :: Expr -> (Expr, [Expr])
application = go []
  where
  go args e = case snd (strip e) of
    App f arg -> go (arg : args) f
    f -> (f, args)

-- | An expression without annotations, and its outermost type.
strip :: Expr -> (Maybe SourceType, Expr)
strip = \case
  PositionedValue _ _ e -> strip e
  TypedValue _ e ty -> (Just ty, snd (strip e))
  e -> (Nothing, e)

callRequest :: (Expr -> Maybe A.Value) -> Call -> Maybe [Expr] -> Either Text A.Value
callRequest reference c applied = case (c.target, applied) of
  (Package specifier, Just args) -> from (package' specifier) args
  (PackageRead specifier path, Just []) -> pure $ readRequest c.binding c.member (package' specifier) path
  (Method _, Just (receiver : args)) | Just value <- reference receiver -> from value args
  _ -> Left "The arguments of this call are unknown."
  where
  from source args = request c.binding c.member source <$> traverse (argument reference) args

-- | Describe a type-checked argument. Literals keep their values so that
-- TypeScript can select overloads and report unknown fields.
argument :: (Expr -> Maybe A.Value) -> Expr -> Either Text A.Value
argument reference expr = case strip expr of
  (Just ty, _) | Nothing <- reference expr, (inputs@(_ : _), output) <- unfoldFunction ty -> callback inputs output
  _ -> value expr
  where
  value e | Just call <- reference e = pure call
  value e = case strip e of
    (_, Literal _ (BooleanLiteral b)) -> literal b
    (_, Literal _ (NumericLiteral n)) -> either literal literal n
    (_, Literal _ (StringLiteral s)) | Just text <- decodeString s -> literal text
    (_, Literal _ (ObjectLiteral fields)) -> record fields value
    (_, Literal _ (ArrayLiteral items)) -> (\described -> tagged "items" ["items" .= described]) <$> traverse value items
    (ty, _) -> maybe (Left "The type of this argument is unknown. Annotate it.") dataType ty

  literal :: A.ToJSON a => a -> Either Text A.Value
  literal a = pure $ tagged "literal" ["value" .= a]

record :: [(PSString, a)] -> (a -> Either Text A.Value) -> Either Text A.Value
record fields describe = (\described -> tagged "record" ["fields" .= described]) <$> traverse field fields
  where
  field (label, a) = (,) <$> maybe (Left "A record label is not valid Unicode.") pure (decodeString label) <*> describe a

dataType :: SourceType -> Either Text A.Value
dataType ty
  | Just name <- lookup ty primitives = pure $ tagged "value" ["type" .= name]
  | ty == foreignType = pure $ tagged "foreign" []
  | ty == uint8ArrayType || ty == uint8ArraySynonym = pure $ tagged "uint8array" []
  | TypeApp _ nullable inner <- ty, nullable == nullableType =
      (\described -> tagged "nullable" ["value" .= described]) <$> dataType inner
  | TypeApp _ mb inner <- ty, mb == maybeType =
      (\described -> tagged "maybe" ["value" .= described]) <$> dataType inner
  | TypeApp _ (TypeApp _ eith l) r <- ty, eith == eitherType =
      (\dl dr -> tagged "either" ["left" .= dl, "right" .= dr]) <$> dataType l <*> dataType r
  | TypeApp _ array item <- ty, array == tyArray = (\described -> tagged "array" ["item" .= described]) <$> dataType item
  | TypeApp _ promise settled <- ty, promise == promiseType =
      (\described -> tagged "promise" ["value" .= described]) <$> if settled == unitType then pure A.Null else dataType settled
  | TypeApp _ rec row <- ty, rec == tyRecord, (items, rest) <- rowToList row, isREmpty rest =
      record [(runLabel i.rowListLabel, i.rowListType) | i <- items] dataType
  | otherwise = Left $ "Unsupported argument type " <> pretty ty
      <> ". Use Int, Number, String, Boolean, Uint8Array, Foreign, or a Maybe, Nullable, Either, array, closed record or promise of these. If the type is not determined, annotate the argument, such as (input :: String)."

-- | An input without a type gets the one the library passes. The result may be
-- such an input, as in @\\x -> x@.
callback :: [SourceType] -> SourceType -> Either Text A.Value
callback inputs output = do
  names <- if inputs == [unitType] then pure [] else traverse input inputs
  result <- case elemIndex ret inputs of
    _ | Just name <- lookup ret primitives -> pure $ tagged "value" ["type" .= name]
      | ret == unitType -> pure $ tagged "unit" []
    Just i -> pure $ tagged "input" ["index" .= i]
    Nothing -> Left $ "Unsupported callback result " <> pretty ret <> ". Use a primitive or Unit, optionally in Effect."
  pure $ tagged "callback" ["inputs" .= names, "output" .= result, "effect" .= effectful]
  where
  (effectful, ret) = case output of
    TypeApp _ eff ty | eff == effectType -> (True, ty)
    _ -> (False, output)
  input = \case
    TUnknown _ _ -> pure Nothing
    TypeVar _ _ -> pure Nothing
    ty -> maybe (Left $ "Unsupported callback input " <> pretty ty <> ". Use Number, String or Boolean.") (pure . Just) (lookup ty primitives)

unfoldFunction :: SourceType -> ([SourceType], SourceType)
unfoldFunction (TypeApp _ (TypeApp _ fn a) b) | fn == tyFunction = first (a :) (unfoldFunction b)
unfoldFunction ty = ([], ty)

pretty :: SourceType -> Text
pretty = T.stripEnd . T.pack . prettyPrintType maxBound

memberNames :: [Call] -> M.Map Ident Ident
memberNames calls = M.fromList $ concatMap (\c -> let d = displayName c in [(c.binding, d), (rawIdent c.binding, d)]) calls
  where
  displayName c = case c.target of
    PackageRead _ path@(_ : _) -> Ident $ T.intercalate "." (runIdent c.member : path)
    _ -> c.member

-- | Use source names in type errors instead of generated ones.
restoreNames :: M.Map Ident Ident -> MultipleErrors -> MultipleErrors
restoreNames sources = onErrorMessages $ \(ErrorMessage hints err) -> ErrorMessage (map hint hints) err
  where
  original name = M.findWithDefault name name sources
  (_, source, _) = everywhereOnValues id (\case { Var pos name -> Var pos (original <$> name); e -> e }) id

  hint = \case
    ErrorInExpression e -> ErrorInExpression (source e)
    ErrorCheckingAccessor e prop -> ErrorCheckingAccessor (source e) prop
    ErrorCheckingType e ty -> ErrorCheckingType (source e) ty
    ErrorInferringType e -> ErrorInferringType (source e)
    ErrorInForeignImport name -> ErrorInForeignImport (original name)
    ErrorInApplication f ty a -> ErrorInApplication (source f) ty (source a)
    other -> other
