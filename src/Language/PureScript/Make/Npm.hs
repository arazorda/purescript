-- | Check imports and direct calls together. The wire format is documented
-- in npm-interop/worker.ts. Only the checked signatures enter externs.
module Language.PureScript.Make.Npm
  ( CallTarget(..)
  , CallQuery
  , Reference(..)
  , CallBatch(..)
  , CallResult(..)
  , compileNpmImports
  , resolveNpmCalls
  , isOpaqueType
  , effectType
  , supportTypes
  ) where

import Prelude

import Control.Applicative ((<|>))
import Control.Monad (unless)
import Control.Monad.Error.Class (MonadError(..))
import Control.Monad.IO.Class (MonadIO(..))
import Data.Aeson ((.=), (.:), (.:?), (.!=))
import Data.Aeson qualified as A
import Data.Aeson.Key qualified as Key
import Data.Aeson.KeyMap qualified as KM
import Data.Aeson.Types qualified as Aeson
import Data.ByteString.Lazy qualified as BL
import Data.Either (partitionEithers)
import Data.List (find, findIndex)
import Data.Map qualified as M
import Data.List.NonEmpty (NonEmpty(..))
import Data.Maybe (mapMaybe)
import Data.Text (Text)
import Data.Text qualified as T
import Data.Vector qualified as V
import Language.PureScript.AST.Declarations (Declaration(..), Expr(Literal, Parens, PositionedValue, TypedValue))
import Language.PureScript.AST.Literals (Literal(..))
import Language.PureScript.AST.SourcePos (SourceAnn, SourceSpan, pattern NullSourceAnn, pattern NullSourceSpan)
import Language.PureScript.Constants.Prim qualified as C
import Language.PureScript.Errors (ErrorMessage(..), ErrorMessageHint(..), MultipleErrors(..), SimpleErrorMessage(..), positionedError)
import Language.PureScript.Label (Label(..))
import Language.PureScript.Make.Monad (Make)
import Language.PureScript.Make.NpmSession (NpmSession, runNpmRequest, withNpmSession)
import Language.PureScript.Environment (function)
import Language.PureScript.Names (Ident, ModuleName(..), ProperName(..), ProperNameType(..), Qualified(..), QualifiedBy(..), disqualify, runIdent)
import Language.PureScript.PSString (decodeString, mkString)
import Language.PureScript.Pretty.Types (prettyPrintType)
import Language.PureScript.Types (RowListItem(..), SourceType, Type(..), everythingOnTypes, getAnnForType, isREmpty, rowToList)
import System.Directory (makeAbsolute)

-- | What a direct call invokes: a named export of a package, or a method of
-- its receiver, which must be the value of an earlier call.
data CallTarget a = Export Text | Receiver a

-- | The site, target, member name and ordinary arguments of a direct call.
type CallQuery = (SourceSpan, CallTarget Expr, Ident, [Expr])

-- | An argument that stands for an earlier call of the batch, by index: its
-- value, or its effect, run once when the referring call runs.
data Reference = ValueOf Int | EffectOf Int

-- | The checked declarations and the direct calls of one module. The
-- classifier recognizes the arguments that refer to earlier calls.
data CallBatch = CallBatch
  { batchDeclarations :: [Declaration]
  , batchReference :: Expr -> Maybe Reference
  , batchCalls :: [CallQuery]
  }

-- | The complete type of a call's binding, and the private type to declare
-- when the call returns an opaque value.
data CallResult = CallResult
  { callType :: SourceType
  , callOpaque :: Maybe (ProperName 'TypeName)
  }

-- | A primitive type supported at the npm boundary.
data NpmPrimitive = NpmInt | NpmNumber | NpmString | NpmBoolean
  deriving (Eq)

-- | An npm import with a normalized signature:
-- @arg1 -> ... -> argN -> Effect result@.
data NpmImport = NpmImport
  { npmSpan :: SourceSpan
  , npmIdent :: Ident
  , npmSpecifier :: Text
  , npmArgs :: [NpmPrimitive]
  , npmResult :: NpmPrimitive
  }

data Invocation = Invocation
  { callSpan :: SourceSpan
  , callTarget :: CallTarget Int
  , callName :: Ident
  , callArgs :: [NpmArg]
  }

data NpmArg = ArgData NpmData | ArgCallback Callback

-- | Data passed to npm. Literals and inline records keep their values so
-- that TypeScript can select overloads and check excess properties.
data NpmData
  = DataPrimitive NpmPrimitive
  | DataLiteral NpmPrimitive A.Value
  | DataRecord [(Text, NpmData)]
  | DataReference Reference

-- An unannotated parameter gets its type from the TypeScript call. A
-- projected result (e.g. \x -> x) retains its relationship to that input.
data Callback = Callback [Maybe NpmPrimitive] CallbackReturn Bool

data CallbackReturn = Returns NpmPrimitive | ReturnsUnit | Parameter Int

-- | Explicit imports alone can be checked after PureScript type checking.
compileNpmImports :: Maybe NpmSession -> FilePath -> FilePath -> [Declaration] -> Make Text
compileNpmImports session worker outputDir decls =
  -- Without calls there are no opaque results, so the module name is unused.
  snd <$> resolveNpmCalls session worker outputDir (ModuleName "") (CallBatch decls (const Nothing) [])

-- | Send one batch per module, including any declared signatures. Results
-- are the binding types in call order and the complete ESM adapter. An
-- opaque result of call @i@ becomes the type @$NpmRef<i>@ of the given module.
resolveNpmCalls :: Maybe NpmSession -> FilePath -> FilePath -> ModuleName -> CallBatch -> Make ([CallResult], Text)
resolveNpmCalls session worker outputDir moduleName batch = do
  imports <- either throwError pure (collectNpmImports batch.batchDeclarations)
  calls <- either (throwError . MultipleErrors) pure (collectNpmCalls batch.batchReference batch.batchCalls)
  case map npmSpan imports <> map callSpan calls of
    [] -> pure ([], "")
    first : rest -> do
      directory <- liftIO $ makeAbsolute outputDir
      let importSites = V.fromList [ importError i.npmSpan i.npmIdent | i <- imports ]
          callSites = V.fromList [ callError c.callSpan c.callTarget c.callName | c <- calls ]
          contractError = A.withObject "error" $ \o -> do
            index <- o .: "index"
            sites <- o .:? "kind" >>= \case
              Just ("import" :: Text) -> pure importSites
              Just "call" -> pure callSites
              Nothing | null calls -> pure importSites
                      | null imports -> pure callSites
              _ -> fail "Unknown npm error kind"
            report <- maybe (fail "Unknown npm error index") pure (sites V.!? index)
            report <$> o .: "message"
          response o = o .:? "errors" >>= \case
            Just [] -> fail "Empty list of npm errors"
            Just errs -> Left . MultipleErrors <$> traverse contractError errs
            Nothing -> Right <$> ((,) <$> parseResults moduleName calls o <*> o .: "js")
          send active = runNpmRequest active worker (encodeNpmRequest directory imports calls) response
      outcome <- liftIO $ maybe (withNpmSession send) send session
      case outcome of
        Left msg -> throwError $ MultipleErrors [ErrorMessage [PositionedError (first :| rest)] (NpmImportError msg)]
        Right result -> either throwError pure result

-- | Find the npm imports among checked declarations and normalize their
-- signatures, or explain every unsupported one at its source span.
collectNpmImports :: [Declaration] -> Either MultipleErrors [NpmImport]
collectNpmImports decls =
  case partitionEithers (mapMaybe npmDeclaration decls) of
    ([], imports) -> Right imports
    (errs, _) -> Left (MultipleErrors errs)
  where
  npmDeclaration = \case
    ExternDeclaration (ss, _) ident ty (Just specifier) -> Just $
      case npmImportSignature ss ty of
        Left (errSpan, msg) -> Left (importError errSpan ident msg)
        Right (args, result) -> Right (NpmImport ss ident specifier args result)
    _ -> Nothing

importError :: SourceSpan -> Ident -> Text -> ErrorMessage
importError ss ident msg =
  ErrorMessage [ErrorInForeignImport ident, positionedError ss] (NpmImportError msg)

callError :: SourceSpan -> CallTarget a -> Ident -> Text -> ErrorMessage
callError ss target name msg =
  ErrorMessage [positionedError ss] . NpmImportError $ described <> ":\n" <> msg
  where
  described = case target of
    Receiver _ -> "In the call to the method " <> runIdent name
    Export specifier -> "In the call to " <> runIdent name <> " from \"" <> specifier <> "\""

-- | Normalize @arg1 -> ... -> argN -> Effect result@, where every argument is
-- @Int@, @Number@, @String@ or @Boolean@ and the result is @Number@, @String@
-- or @Boolean@. Types are compared by their fully qualified names, so local
-- types that shadow these names are rejected. Type synonyms are not expanded.
--
-- On failure, returns the span of the offending type (or the given
-- declaration span when the type has none) and an explanation.
npmImportSignature :: SourceSpan -> SourceType -> Either (SourceSpan, Text) ([NpmPrimitive], NpmPrimitive)
npmImportSignature declSpan = go []
  where
  go args ty = case stripType ty of
    TypeApp _ (TypeApp _ fn a) b | isConstructor C.Function fn -> do
      arg <- argument a
      go (arg : args) b
    TypeApp _ eff r | isConstructor effectType eff -> do
      res <- result r
      pure (reverse args, res)
    other -> Left (at other, unsupported "type" other <> " npm imports must be curried functions of primitive arguments that return Effect, such as Int -> Effect String. Type synonyms are not expanded.")

  argument ty = case primitiveType ty of
    Just p -> Right p
    Nothing -> Left (at ty, unsupported "argument" ty <> " Arguments must be Int, Number, String or Boolean.")

  result ty = case primitiveType ty of
    Just NpmInt -> Left (at ty, "An npm import cannot return Int, because a JavaScript number is not necessarily an integer. Use Number instead.")
    Just p -> Right p
    Nothing -> Left (at ty, unsupported "result" ty <> " Results must be Number, String or Boolean.")

  at ty = preferSpan (fst (getAnnForType ty)) declSpan

-- | Collect the arguments of every call, or explain every unsupported one.
-- A method's receiver must be the value of an earlier call.
collectNpmCalls :: (Expr -> Maybe Reference) -> [CallQuery] -> Either [ErrorMessage] [Invocation]
collectNpmCalls reference calls =
  case partitionEithers (map collect calls) of
    ([], collected) -> Right collected
    (errs, _) -> Left (concat errs)
  where
  collect (ss, target, name, args) =
    let callee = case target of
          Export specifier -> Right (Export specifier)
          Receiver receiver -> case npmArgument reference ss receiver of
            Right (ArgData (DataReference (ValueOf i))) -> Right (Receiver i)
            Right _ -> Left (ss, "The receiver of a method call must be a value returned by an earlier npm call.")
            Left err -> Left err
        (argErrors, collected) = partitionEithers (map (npmArgument reference ss) args)
    in case (callee, argErrors) of
      (Right resolved, []) -> Right (Invocation ss resolved name collected)
      _ -> Left [ callError s target name msg | (s, msg) <- either pure (const []) callee <> argErrors ]

-- | Describe a type-checked argument. Inline primitive literals and record
-- literals are preserved, recursively. Other expressions are described by
-- their inferred type, recovering the types of record literal fields from the
-- inferred record type where the field expression itself is not annotated.
npmArgument :: (Expr -> Maybe Reference) -> SourceSpan -> Expr -> Either (SourceSpan, Text) NpmArg
npmArgument reference = go Nothing
  where
  go :: Maybe SourceType -> SourceSpan -> Expr -> Either (SourceSpan, Text) NpmArg
  go known ss expr = case reference expr of
    Just r -> Right (ArgData (DataReference r))
    Nothing -> case expr of
      PositionedValue ss' _ e -> go known (preferSpan ss' ss) e
      TypedValue _ e ty -> go (preferType known ty) ss e
      Parens e -> go known ss e
      Literal _ (BooleanLiteral b) -> literal NpmBoolean (A.Bool b)
      Literal _ (NumericLiteral (Left i)) -> literal NpmInt (A.toJSON i)
      Literal _ (NumericLiteral (Right d)) -> literal NpmNumber (A.toJSON d)
      Literal _ (StringLiteral s) -> case decodeString s of
        Just text -> literal NpmString (A.String text)
        Nothing -> Left (ss, "This string literal is not valid UTF-16 and cannot be passed to JavaScript.")
      Literal _ (ObjectLiteral fields) -> ArgData . DataRecord <$> traverse (field known ss) fields
      _ -> case known of
        Just ty | Just _ <- splitFunction ty -> ArgCallback <$> callbackType ss ty
                | otherwise -> ArgData <$> typeArgument ss ty
        Nothing -> Left (ss, "The type of this argument is unknown. " <> annotate)

  literal p value = Right (ArgData (DataLiteral p value))

  field known ss (label, e) = do
    key <- labelText ss (Label label)
    go (known >>= recordFieldType (Label label)) ss e >>= \case
      ArgData value -> pure (key, value)
      ArgCallback{} -> Left (ss, "Pass callbacks as direct arguments, outside records.")

splitFunction :: SourceType -> Maybe (SourceType, SourceType)
splitFunction ty = case stripType ty of
  TypeApp _ (TypeApp _ fn a) b | isConstructor C.Function fn -> Just (stripType a, stripType b)
  _ -> Nothing

callbackType :: SourceSpan -> SourceType -> Either (SourceSpan, Text) Callback
callbackType ss original = collect [] original
  where
  collect args ty
    | Just (a, b) <- splitFunction ty = collect (a : args) b
    | TypeApp _ eff ret <- ty, isConstructor effectType eff = finish (reverse args) True (stripType ret)
    | otherwise = finish (reverse args) False ty

  finish args isEffect ret = do
    -- The single Unit argument of a nullary JS callback is supplied by the adapter.
    inputs <- case args of
      [arg] | isEffect && isConstructor unitType arg -> pure []
      _ -> traverse input args
    result <- case primitiveType ret of
      Just p -> pure (Returns p)
      Nothing | isEffect && isConstructor unitType ret -> pure ReturnsUnit
              | Just i <- findIndex (sameVariable ret) args -> pure (Parameter i)
              | otherwise -> Left (ss, "Unsupported callback result " <> pretty ret <> ". Use a primitive, Effect of a primitive or Effect Unit.")
    pure (Callback inputs result isEffect)

  input ty = case primitiveType ty of
    Just NpmInt -> Left (ss, "JavaScript numbers passed to callbacks require Number instead of Int.")
    Just p -> pure (Just p)
    Nothing | sameVariable ty ty -> pure Nothing
            | otherwise -> Left (ss, "Unsupported callback input " <> pretty ty <> ". Use Number, String or Boolean.")

  sameVariable (TUnknown _ a) (TUnknown _ b) = a == b
  sameVariable (TypeVar _ a) (TypeVar _ b) = a == b
  sameVariable _ _ = False

-- | Describe an argument by its inferred type.
typeArgument :: SourceSpan -> SourceType -> Either (SourceSpan, Text) NpmData
typeArgument ss ty
  | Just p <- primitiveType ty = Right (DataPrimitive p)
  | Just row <- recordRow ty =
      case rowToList (stripType row) of
        (items, rest)
          | isREmpty (stripType rest) -> DataRecord <$> traverse item items
          | otherwise -> Left (ss, "The record type " <> pretty ty <> " is not closed. " <> annotate)
  | hasVariables ty = Left (ss, "The type " <> pretty ty <> " of this argument is not fully determined. " <> annotate)
  | otherwise = Left (ss, "Unsupported argument type " <> pretty ty <> ". Arguments must be Int, Number, String, Boolean or records of these.")
  where
  item i = do
    key <- labelText ss i.rowListLabel
    value <- typeArgument ss i.rowListType
    pure (key, value)

-- | Keep the outermost known type, unless an inner annotation is more
-- specific: it has no unresolved variables where the outer type has some.
preferType :: Maybe SourceType -> SourceType -> Maybe SourceType
preferType (Just outer) inner
  | hasVariables outer, not (hasVariables inner) = Just inner
preferType known inner = known <|> Just inner

hasVariables :: SourceType -> Bool
hasVariables = everythingOnTypes (||) $ \case
  TUnknown{} -> True
  TypeVar{} -> True
  Skolem{} -> True
  ForAll{} -> True
  _ -> False

annotate :: Text
annotate = "Annotate the input with a concrete type, such as (input :: String) or ({ async: false } :: { async :: Boolean })."

recordRow :: SourceType -> Maybe SourceType
recordRow ty = case stripType ty of
  TypeApp _ record row | isConstructor C.Record record -> Just row
  _ -> Nothing

recordFieldType :: Label -> SourceType -> Maybe SourceType
recordFieldType label ty = do
  row <- recordRow ty
  case filter ((== label) . rowListLabel) (fst (rowToList (stripType row))) of
    i : _ -> Just i.rowListType
    [] -> Nothing

labelText :: SourceSpan -> Label -> Either (SourceSpan, Text) Text
labelText ss (Label label) = case decodeString label of
  Just text -> Right text
  Nothing -> Left (ss, "A record label is not valid UTF-16 and cannot be passed to JavaScript.")

preferSpan :: SourceSpan -> SourceSpan -> SourceSpan
preferSpan NullSourceSpan fallback = fallback
preferSpan ss _ = ss

-- | Decode the results and callback contexts of a batch into the complete
-- binding type of every call.
parseResults :: ModuleName -> [Invocation] -> A.Object -> Aeson.Parser [CallResult]
parseResults _ [] _ = pure []
parseResults moduleName calls o = do
  values <- o .: "results"
  unless (length values == length calls) . fail $
    "expected " <> show (length calls) <> " results, not " <> show (length values)
  results <- sequence (zipWith3 (parseResult moduleName) [0 ..] (map callSpan calls) values)
  entries <- o .:? "callbacks" .!= []
  contexts <- M.fromList <$> traverse context entries
  let types = V.fromList (map fst results)
      earlier :: Int -> Aeson.Parser SourceType
      earlier i = maybe (fail ("unknown call " <> show i)) pure (types V.!? i)
      dataType = \case
        DataPrimitive p -> pure (primitive p)
        DataLiteral p _ -> pure (primitive p)
        DataRecord fields -> recordType NullSourceAnn <$> traverse (traverse dataType) fields
        DataReference (ValueOf i) -> earlier i
        DataReference (EffectOf i) -> effect <$> earlier i
      argType i (j, arg) = case arg of
        ArgData d -> dataType d
        ArgCallback cb -> maybe (fail ("missing callback contexts for call " <> show i)) (callbackSignature cb) (M.lookup (i, j) contexts)
      signature (i, c, (result, opaque)) = do
        -- A method's receiver is its first argument on the PureScript side.
        receiver <- case c.callTarget of
          Receiver r -> pure <$> earlier r
          Export _ -> pure []
        args <- traverse (argType i) (zip [0 :: Int ..] c.callArgs)
        pure (CallResult (foldr function (effect result) (receiver <> args)) opaque)
  traverse signature (zip3 [0 :: Int ..] calls results)
  where
  context = A.withObject "callback context" $ \entry -> do
    key <- (,) <$> entry .: "index" <*> entry .: "arg"
    args <- entry .: "args" >>= traverse callbackInput
    pure ((key :: (Int, Int)), args)
  callbackInput = A.withText "callback parameter" $ \name ->
    maybe (fail "unsupported callback parameter") pure $
      find ((== name) . primitiveName) [NpmNumber, NpmString, NpmBoolean]

-- | The type of a callback, given the primitive inputs the worker found.
callbackSignature :: Callback -> [NpmPrimitive] -> Aeson.Parser SourceType
callbackSignature (Callback inputs result isEffect) actual = do
  unless (length inputs == length actual && and (zipWith (\p a -> maybe True (== a) p) inputs actual)) $
    fail "inconsistent callback parameters"
  let args = if null actual then [unit] else map primitive actual
  ret <- case result of
    Returns p -> pure (primitive p)
    ReturnsUnit -> pure unit
    Parameter i -> maybe (fail "unknown callback result parameter") pure (lookup i (zip [0 ..] args))
  pure (foldr function (if isEffect then effect ret else ret) args)
  where
  unit = TypeConstructor NullSourceAnn unitType

-- | Decode the result of the call with the given index as a PureScript type
-- annotated with the call's span. Only the top level may be opaque, and it
-- must name its own call.
parseResult :: ModuleName -> Int -> SourceSpan -> A.Value -> Aeson.Parser (SourceType, Maybe (ProperName 'TypeName))
parseResult moduleName own ss = \case
  A.Object o | [("opaque", value)] <- KM.toList o -> do
    i <- A.parseJSON value
    unless (i == own) . fail $ "the opaque result of call " <> show own <> " names call " <> show i
    let name = ProperName (opaquePrefix <> T.pack (show i))
    pure (TypeConstructor ann (Qualified (ByModuleName moduleName) name), Just name)
  value -> (, Nothing) <$> go value
  where
  ann = (ss, [])
  go = \case
    A.String name | Just ty <- lookup name named -> pure (TypeConstructor ann ty)
    A.Object o -> case KM.toList o of
      [("promise", inner)] -> TypeApp ann (TypeConstructor ann npmPromiseType) <$> go inner
      [("union", members)] -> A.parseJSON members >>= \case
        [a, b] -> (\x -> TypeApp ann (TypeApp ann (TypeConstructor ann npmUnionType) x)) <$> go a <*> go b
        _ -> fail "expected a union of exactly two results"
      [("record", A.Object fields)] ->
        recordType ann <$> traverse (\(key, field) -> (Key.toText key,) <$> go field) (KM.toList fields)
      _ -> fail $ "unsupported result " <> show (A.Object o)
    other -> fail $ "unsupported result " <> show other
  named = ("Unit", unitType) : [ (primitiveName p, primitiveConstructor p) | p <- [NpmNumber, NpmString, NpmBoolean] ]

recordType :: SourceAnn -> [(Text, SourceType)] -> SourceType
recordType ann fields = TypeApp ann (TypeConstructor ann C.Record) $
  foldr (\(key, ty) row -> RCons ann (Label (mkString key)) ty row) (REmpty ann) fields

primitive :: NpmPrimitive -> SourceType
primitive = TypeConstructor NullSourceAnn . primitiveConstructor

effect :: SourceType -> SourceType
effect = TypeApp NullSourceAnn (TypeConstructor NullSourceAnn effectType)

primitiveType :: SourceType -> Maybe NpmPrimitive
primitiveType ty = case stripType ty of
  TypeConstructor _ name -> find ((== name) . primitiveConstructor) [NpmInt, NpmNumber, NpmString, NpmBoolean]
  _ -> Nothing

primitiveConstructor :: NpmPrimitive -> Qualified (ProperName 'TypeName)
primitiveConstructor = \case
  NpmInt -> C.Int
  NpmNumber -> C.Number
  NpmString -> C.String
  NpmBoolean -> C.Boolean

primitiveName :: NpmPrimitive -> Text
primitiveName = runProperName . disqualify . primitiveConstructor

isConstructor :: Qualified (ProperName 'TypeName) -> SourceType -> Bool
isConstructor name ty = case stripType ty of
  TypeConstructor _ name' -> name == name'
  _ -> False

stripType :: SourceType -> SourceType
stripType = \case
  ParensInType _ ty -> stripType ty
  KindedType _ ty _ -> stripType ty
  ty -> ty

unsupported :: Text -> SourceType -> Text
unsupported what ty = "Unsupported " <> what <> " " <> pretty ty <> "."

pretty :: SourceType -> Text
pretty = T.pack . prettyPrintType maxBound

opaquePrefix :: Text
opaquePrefix = "$NpmRef"

-- | Whether a type is the private type of an opaque call result.
isOpaqueType :: ProperName a -> Bool
isOpaqueType (ProperName name) = opaquePrefix `T.isPrefixOf` name

unitType, effectType, npmPromiseType, npmUnionType :: Qualified (ProperName 'TypeName)
unitType = Qualified (ByModuleName (ModuleName "Data.Unit")) (ProperName "Unit")
effectType = Qualified (ByModuleName (ModuleName "Effect")) (ProperName "Effect")
npmPromiseType = Qualified (ByModuleName (ModuleName "JS.Npm")) (ProperName "Promise")
npmUnionType = Qualified (ByModuleName (ModuleName "JS.Npm")) (ProperName "JSUnion")

-- | The types that call signatures may introduce, which the module must import.
supportTypes :: [Qualified (ProperName 'TypeName)]
supportTypes = [effectType, npmPromiseType, npmUnionType]

-- | Encode a worker request for the given absolute directory.
encodeNpmRequest :: FilePath -> [NpmImport] -> [Invocation] -> BL.ByteString
encodeNpmRequest directory imports calls = A.encode . A.object $
  ["directory" .= directory]
    <> ["imports" .= map encodeImport imports | not (null imports)]
    <> concat [ ["calls" .= map encodeCall calls, "references" .= True] | not (null calls) ]
  where
  encodeImport i = A.object
    [ "specifier" .= i.npmSpecifier
    , "name" .= runIdent i.npmIdent
    , "args" .= map primitiveName i.npmArgs
    , "result" .= primitiveName i.npmResult
    ]
  encodeCall c = A.object $ target c.callTarget <> ["name" .= runIdent c.callName, "args" .= map encodeArg c.callArgs]
  target = \case
    Export specifier -> ["specifier" .= specifier]
    Receiver i -> ["receiver" .= i]
  encodeArg = \case
    ArgData value -> encodeData value
    ArgCallback (Callback inputs result isEffect) -> A.object ["callback" .= A.object
      [ "args" .= map (fmap primitiveName) inputs
      , "effect" .= isEffect
      , "result" .= case result of
          Returns p -> A.String (primitiveName p)
          ReturnsUnit -> A.String "Unit"
          Parameter i -> A.object ["param" .= i]
      ]]
  encodeData = \case
    DataPrimitive p -> A.String (primitiveName p)
    DataLiteral _ value -> A.object ["literal" .= value]
    DataRecord fields -> A.object ["record" .= A.object [ Key.fromText key .= encodeData value | (key, value) <- fields ]]
    DataReference (ValueOf i) -> A.object ["ref" .= i]
    DataReference (EffectOf i) -> A.object ["invoke" .= i]
