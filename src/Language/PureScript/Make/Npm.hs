-- | Checked npm foreign imports and direct npm calls.
--
-- A declaration such as
--
-- > foreign import nanoid from "nanoid" :: Int -> Effect String
--
-- and a direct call such as
--
-- > import npm "marked" as Marked
-- > render input = Marked.parse(input, { async: false })
--
-- are checked against the TypeScript declarations installed for the consuming
-- project by a Node worker (@npm-interop/worker.ts@). The worker also emits the
-- ESM adapters that implement them.
--
-- Wire protocol: the worker is run as @node -- <worker>@. It reads one UTF-8
-- JSON request from stdin until EOF, with one or both arrays. Imports
--
-- > { directory: string
-- > , imports: [{ specifier: string, name: string
-- >             , args: Array<"Int" | "Number" | "String" | "Boolean">
-- >             , result: "Number" | "String" | "Boolean" }] }
--
-- are answered by @{ js: string }@. Calls
--
-- > { directory: string, references: true, calls: Call[] }
-- > Call = { specifier: string, name: string, args: Arg[] }
-- >      | { receiver: number, name: string, args: Arg[] }
-- > Arg = "Int" | "Number" | "String" | "Boolean"
-- >     | { literal: boolean | string | number }
-- >     | { record: { [key: string]: Arg } }
-- >     | { ref: number } | { invoke: number }
--
-- are answered by @{ js: string, results: Result[] }@ in request order, where
--
-- > Result = "String" | "Number" | "Boolean" | { promise: Result }
-- >        | { union: [Result, Result] } | { record: { [key: string]: Result } }
-- >        | { opaque: number }
--
-- A @ref@ passes the value an earlier call returned, an @invoke@ passes an
-- earlier call's effect, run once when the enclosing call runs, and a
-- @receiver@ calls a method of an earlier call's value. They refer to calls
-- by their zero-based index, which must be smaller than the referring call's.
-- An @opaque@ result appears only at the top level and names its own call.
--
-- The call adapters are exported as @$npmCall0@, @$npmCall1@, ... Contract
-- failures are reported as @{ errors: [{ index: number, message: string }] }@,
-- where @index@ is a zero-based index into @imports@ or @calls@. Mixed
-- requests also return @kind@ ("import" or "call") on errors. Either answer
-- exits with code 0. A malformed request or an internal failure may exit with
-- a nonzero code and report on stderr.
module Language.PureScript.Make.Npm (compileNpmImports, resolveNpmCalls) where

import Prelude

import Control.Applicative ((<|>))
import Control.Concurrent.Async.Lifted (concurrently)
import Control.Exception (IOException, finally, throwIO, try)
import Control.Monad.Error.Class (MonadError(..))
import Control.Monad.IO.Class (MonadIO(..))
import Data.Aeson ((.=), (.:), (.:?))
import Data.Aeson qualified as A
import Data.Aeson.Key qualified as Key
import Data.Aeson.KeyMap qualified as KM
import Data.Aeson.Types qualified as Aeson
import Data.ByteString qualified as B
import Data.ByteString.Lazy qualified as BL
import Data.Char (isDigit)
import Data.Either (partitionEithers)
import Data.List.NonEmpty (NonEmpty(..))
import Data.Maybe (mapMaybe)
import Data.Text (Text)
import Data.Text qualified as T
import Data.Text.Encoding qualified as TE
import Data.Text.Encoding.Error qualified as TEE
import Language.PureScript.AST.Declarations (Declaration(..), Expr(..))
import Language.PureScript.AST.Literals (Literal(..))
import Language.PureScript.AST.SourcePos (SourceSpan, pattern NullSourceSpan)
import Language.PureScript.Constants.Prim qualified as C
import Language.PureScript.Errors (ErrorMessage(..), ErrorMessageHint(..), MultipleErrors(..), SimpleErrorMessage(..), positionedError)
import Language.PureScript.Label (Label(..))
import Language.PureScript.Make.Monad (Make)
import Language.PureScript.Names (Ident(..), ModuleName(..), ProperName(..), ProperNameType(..), Qualified(..), QualifiedBy(..), runIdent)
import Language.PureScript.PSString (decodeString, mkString)
import Language.PureScript.Pretty.Types (prettyPrintType)
import Language.PureScript.Types (RowListItem(..), SourceType, Type(..), everythingOnTypes, getAnnForType, isREmpty, rowToList)
import System.Directory (makeAbsolute)
import System.Exit (ExitCode(..))
import System.IO (hClose, hSetBinaryMode)
import System.Process (CreateProcess(..), StdStream(..), proc, waitForProcess, withCreateProcess)
import Text.Read (readMaybe)

-- | A primitive type supported at the npm boundary.
data NpmPrimitive = NpmInt | NpmNumber | NpmString | NpmBoolean
  deriving (Show, Eq)

-- | An npm import with a normalized signature:
-- @arg1 -> ... -> argN -> Effect result@.
data NpmImport = NpmImport
  { npmSpan :: SourceSpan
  , npmIdent :: Ident
  , npmSpecifier :: Text
  , npmArgs :: [NpmPrimitive]
  , npmResult :: NpmPrimitive
  } deriving (Show, Eq)

-- | An argument of a direct npm call. Literals and inline records keep their
-- values so that TypeScript can select overloads and check excess properties.
data NpmArg
  = ArgPrimitive NpmPrimitive
  | ArgLiteral A.Value
  | ArgRecord [(Text, NpmArg)]
  -- | The value returned by an earlier call, by its index in the batch.
  | ArgRef Int
  -- | The effect of an earlier call, run once when the enclosing call runs.
  | ArgInvoke Int
  deriving (Show, Eq)

-- | The result type of a direct npm call, as reported by the worker.
data NpmResult
  = ResultPrimitive NpmPrimitive
  | ResultPromise NpmResult
  | ResultUnion NpmResult NpmResult
  | ResultRecord [(Text, NpmResult)]
  -- | A module-private opaque value, named by its own call's index.
  | ResultOpaque Int
  deriving (Show, Eq)

-- | Explicit imports alone can be checked after PureScript type checking.
compileNpmImports :: FilePath -> FilePath -> [Declaration] -> Make Text
compileNpmImports worker outputDir decls =
  -- Without calls there are no opaque results, so the module name is unused.
  snd <$> resolveNpmCalls worker outputDir (ModuleName "") decls []

-- | Send one batch per module, including any declared signatures. Results
-- are the pure return types in call order and the complete ESM adapter.
--
-- A call with an empty specifier is a method call, whose first argument is
-- its receiver. Arguments may contain @$npmRef<i>@ and @$npmInvoke<i>@
-- variables, which stand for the value and the effect of earlier call @i@.
-- An opaque result of call @i@ becomes the type @$NpmRef<i>@ of the given
-- module.
resolveNpmCalls
  :: FilePath
  -> FilePath
  -> ModuleName
  -> [Declaration]
  -> [(SourceSpan, Text, Ident, [Expr])]
  -> Make ([SourceType], Text)
resolveNpmCalls worker outputDir moduleName decls calls = do
  imports <- either throwError pure (collectNpmImports decls)
  encoded <- either (throwError . MultipleErrors) pure (collectNpmCalls calls)
  case map npmSpan imports <> map callSpan calls of
    [] -> pure ([], "")
    first : rest -> do
      let everySpan = first :| rest
      directory <- liftIO $ makeAbsolute outputDir
      outcome <- invokeWorker worker everySpan (encodeNpmRequest directory imports encoded) $ \o -> do
        js <- o .: "js"
        results <- if null calls then pure [] else o .: "results"
        (js,) <$> traverse (uncurry parseResult) (zip [0 ..] results)
      case outcome of
        Right (js, results)
          | length results == length calls ->
              pure (zipWith (resultType moduleName) (map callSpan calls) results, js)
          | otherwise ->
              throwError . spannedError everySpan $
                "The npm import checker returned " <> T.pack (show (length results))
                  <> " results for " <> T.pack (show (length calls)) <> " calls."
        Left errs -> contractFailure everySpan errs $ \kind index ->
          case kind of
            Nothing | null calls -> locateImport imports index
                    | null imports -> locateCall index
            Just "import" -> locateImport imports index
            Just "call" -> locateCall index
            _ -> Nothing
  where
  callSpan (ss, _, _, _) = ss
  locateImport imports index = case drop index imports of
    i : _ -> Just $ importError i.npmSpan i.npmIdent
    [] -> Nothing
  locateCall index = case drop index calls of
    (ss, specifier, name, _) : _ -> Just $ callError ss specifier name
    [] -> Nothing

-- | Run the worker on one request. Process failures and malformed output are
-- reported at every given span. Contract failures are returned as
-- @(kind, index, message)@ pairs; otherwise the response object is decoded with the
-- given parser.
invokeWorker
  :: FilePath
  -> NonEmpty SourceSpan
  -> BL.ByteString
  -> (A.Object -> Aeson.Parser a)
  -> Make (Either [(Maybe Text, Int, Text)] a)
invokeWorker worker everySpan request success = do
  outcome <- liftIO . try $ runWorker worker request
  case outcome of
    Left (err :: IOException) ->
      failure $ "Could not run the npm import checker " <> T.pack (show worker)
        <> " with node: " <> T.pack (show err)
    Right (ExitFailure code, _, stderr) ->
      failure $ "The npm import checker exited with code " <> T.pack (show code) <> "."
        <> describeStderr stderr
    Right (ExitSuccess, stdout, stderr) ->
      case A.eitherDecodeStrict' stdout >>= Aeson.parseEither response of
        Left err ->
          failure $ "The npm import checker returned an invalid response: " <> T.pack err
            <> describeStderr stderr
        Right (Left []) ->
          failure "The npm import checker reported failure without an explanation."
        Right result -> pure result
  where
  failure :: Text -> Make b
  failure = throwError . spannedError everySpan

  response = A.withObject "response" $ \o -> do
    errs <- o .:? "errors"
    case errs of
      Just list -> Left <$> traverse contractError list
      Nothing -> Right <$> success o

  contractError :: A.Value -> Aeson.Parser (Maybe Text, Int, Text)
  contractError = A.withObject "error" $ \o ->
    (,,) <$> o .:? "kind" <*> o .: "index" <*> o .: "message"

  describeStderr :: B.ByteString -> Text
  describeStderr bytes =
    case T.strip (decodeLenient bytes) of
      "" -> ""
      text -> "\n" <> text

-- | Report contract failures at the span of the request item each refers to,
-- or at every span when an index is out of range.
contractFailure
  :: NonEmpty SourceSpan
  -> [(Maybe Text, Int, Text)]
  -> (Maybe Text -> Int -> Maybe (Text -> ErrorMessage))
  -> Make b
contractFailure everySpan errs locate =
  case traverse (\(kind, index, msg) -> ($ msg) <$> (validIndex index >>= locate kind)) errs of
    Just located -> throwError $ MultipleErrors located
    Nothing -> throwError . spannedError everySpan $
      "The npm import checker reported errors for unknown requests:\n"
        <> T.unlines [ T.pack (show i) <> ": " <> msg | (_, i, msg) <- errs ]
  where
  validIndex index = if index >= 0 then Just index else Nothing

spannedError :: NonEmpty SourceSpan -> Text -> MultipleErrors
spannedError sss msg = MultipleErrors [ErrorMessage [PositionedError sss] (NpmImportError msg)]

-- | Find the npm imports among checked declarations and normalize their
-- signatures, or explain every unsupported one at its source span.
collectNpmImports :: [Declaration] -> Either MultipleErrors [NpmImport]
collectNpmImports decls =
  case partitionEithers (mapMaybe npmDeclaration decls) of
    ([], imports) -> Right imports
    (errs, _) -> Left (MultipleErrors errs)
  where
  npmDeclaration :: Declaration -> Maybe (Either ErrorMessage NpmImport)
  npmDeclaration = \case
    ExternDeclaration (ss, _) ident ty (Just specifier) -> Just $
      case validate ss ident ty of
        Left (errSpan, msg) -> Left (importError errSpan ident msg)
        Right (args, result) -> Right (NpmImport ss ident specifier args result)
    _ -> Nothing

  validate ss ident ty
    | invalidExportName ident = Left (ss, invalidExportNameMessage ident)
    | otherwise = npmImportSignature ss ty

importError :: SourceSpan -> Ident -> Text -> ErrorMessage
importError ss ident msg =
  ErrorMessage [ErrorInForeignImport ident, positionedError ss] (NpmImportError msg)

callError :: SourceSpan -> Text -> Ident -> Text -> ErrorMessage
callError ss specifier name msg =
  ErrorMessage [positionedError ss] . NpmImportError $ target <> ":\n" <> msg
  where
  target
    | T.null specifier = "In the call to the method " <> runIdent name
    | otherwise = "In the call to " <> runIdent name <> " from \"" <> specifier <> "\""

invalidExportName :: Ident -> Bool
invalidExportName = T.any (== '\'') . runIdent

invalidExportNameMessage :: Ident -> Text
invalidExportNameMessage ident =
  "The name " <> runIdent ident <> " cannot be imported from npm because it is not a valid JavaScript identifier."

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
    other -> Left (at other, notEffect other)

  argument ty = case primitiveType ty of
    Just p -> Right p
    Nothing -> Left (at ty, unsupported "argument" ty <> " Arguments must be Int, Number, String or Boolean.")

  result ty = case primitiveType ty of
    Just NpmInt -> Left (at ty, "An npm import cannot return Int, because a JavaScript number is not necessarily an integer. Use Number instead.")
    Just p -> Right p
    Nothing -> Left (at ty, unsupported "result" ty <> " Results must be Number, String or Boolean.")

  notEffect ty = case ty of
    ForAll{} -> "npm imports cannot be polymorphic. Expected a type of the form Int -> Effect String."
    ConstrainedType{} -> "npm imports cannot have type class constraints. Expected a type of the form Int -> Effect String."
    _ -> unsupported "type" ty <> " npm imports must be curried functions of primitive arguments that return Effect, such as Int -> Effect String. Type synonyms are not expanded."

  at ty = case fst (getAnnForType ty) of
    NullSourceSpan -> declSpan
    ss -> ss

-- | Collect the arguments of every call, or explain every unsupported one.
collectNpmCalls :: [(SourceSpan, Text, Ident, [Expr])] -> Either [ErrorMessage] [A.Value]
collectNpmCalls calls =
  case partitionEithers (zipWith collectCall [0 ..] calls) of
    ([], encoded) -> Right encoded
    (errs, _) -> Left (concat errs)
  where
  collectCall index (ss, specifier, name, args) =
    let nameErrors = [ callError ss specifier name (invalidExportNameMessage name) | invalidExportName name ]
        (targetErrors, target, ordinary) = callTarget index ss specifier args
        (argErrors, encodedArgs) = partitionEithers (map (npmArgument index ss) ordinary)
    in case nameErrors <> [ callError s specifier name msg | (s, msg) <- targetErrors <> argErrors ] of
      [] -> Right . A.object $ target <>
        [ "name" .= runIdent name
        , "args" .= map encodeArg encodedArgs
        ]
      errs -> Left errs

  -- A method call (empty specifier) takes its receiver as the first
  -- argument, which must be the value of an earlier call.
  callTarget :: Int -> SourceSpan -> Text -> [Expr] -> ([(SourceSpan, Text)], [Aeson.Pair], [Expr])
  callTarget index ss specifier args
    | T.null specifier = case args of
        receiver : rest -> case npmArgument index ss receiver of
          Right (ArgRef i) -> ([], ["receiver" .= i], rest)
          Left err -> ([err], [], rest)
          Right _ -> ([(ss, "The receiver of a method call must be a value returned by an earlier npm call.")], [], rest)
        [] -> ([(ss, "A method call has no receiver.")], [], [])
    | otherwise = ([], ["specifier" .= specifier], args)

-- | Describe a type-checked argument. Inline primitive literals and record
-- literals are preserved, recursively. Other expressions are described by
-- their inferred type, recovering the types of record literal fields from the
-- inferred record type where the field expression itself is not annotated.
--
-- The variables @$npmRef<i>@ and @$npmInvoke<i>@ stand for the value and the
-- effect of earlier call @i@ of the batch, whose index must be smaller than
-- the given index of the current call.
npmArgument :: Int -> SourceSpan -> Expr -> Either (SourceSpan, Text) NpmArg
npmArgument current = go Nothing
  where
  go :: Maybe SourceType -> SourceSpan -> Expr -> Either (SourceSpan, Text) NpmArg
  go known ss = \case
    PositionedValue ss' _ e -> go known (preferSpan ss' ss) e
    TypedValue _ e ty -> go (preferType known ty) ss e
    Parens e -> go known ss e
    Var ss' (Qualified _ (Ident name)) | Just arg <- referenceMarker name ->
      reference (preferSpan ss' ss) arg
    Literal ss' lit -> literal known (preferSpan ss' ss) lit
    _ -> case known of
      Just ty -> typeArgument ss ty
      Nothing -> Left (ss, "The type of this argument is unknown. " <> annotate)

  literal known ss = \case
    BooleanLiteral b -> Right (ArgLiteral (A.Bool b))
    NumericLiteral (Left i) -> Right (ArgLiteral (A.toJSON i))
    NumericLiteral (Right d) -> Right (ArgLiteral (A.toJSON d))
    StringLiteral s -> case decodeString s of
      Just text -> Right (ArgLiteral (A.String text))
      Nothing -> Left (ss, "This string literal is not valid UTF-16 and cannot be passed to JavaScript.")
    CharLiteral _ -> Left (ss, "A Char cannot be passed to an npm function. Use a String instead.")
    ArrayLiteral _ -> Left (ss, "Arrays cannot be passed to npm functions yet.")
    ObjectLiteral fields -> ArgRecord <$> traverse (field known ss) fields

  field known ss (label, e) = do
    key <- labelText ss (Label label)
    value <- go (known >>= recordFieldType (Label label)) ss e
    pure (key, value)

  reference ss arg = case arg of
    ArgRef i | i < current -> Right arg
    ArgInvoke i | i < current -> Right arg
    _ -> Left (ss, "This argument refers to an npm call that is not evaluated before call " <> T.pack (show current) <> ".")

-- | Recognize @$npmRef<i>@ and @$npmInvoke<i>@.
referenceMarker :: Text -> Maybe NpmArg
referenceMarker name =
  ArgRef <$> (T.stripPrefix "$npmRef" name >>= decimal)
    <|> ArgInvoke <$> (T.stripPrefix "$npmInvoke" name >>= decimal)
  where
  decimal digits
    | not (T.null digits), T.all isDigit digits = readMaybe (T.unpack digits)
    | otherwise = Nothing

-- | Describe an argument by its inferred type.
typeArgument :: SourceSpan -> SourceType -> Either (SourceSpan, Text) NpmArg
typeArgument ss ty
  | Just p <- primitiveType ty = Right (ArgPrimitive p)
  | Just row <- recordRow ty =
      case rowToList (stripType row) of
        (items, rest)
          | isREmpty (stripType rest) -> ArgRecord <$> traverse item items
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

encodeArg :: NpmArg -> A.Value
encodeArg = \case
  ArgPrimitive p -> A.String (primitiveName p)
  ArgLiteral value -> A.object ["literal" .= value]
  ArgRecord fields -> A.object
    ["record" .= A.object [ Key.fromText key .= encodeArg value | (key, value) <- fields ]]
  ArgRef i -> A.object ["ref" .= i]
  ArgInvoke i -> A.object ["invoke" .= i]

-- | Decode the result of the call with the given index. Only the top level
-- may be opaque, and it must name its own call.
parseResult :: Int -> A.Value -> Aeson.Parser NpmResult
parseResult own = \case
  A.Object o | [("opaque", value)] <- KM.toList o -> do
    i <- A.parseJSON value
    if i == own
      then pure (ResultOpaque i)
      else fail $ "the opaque result of call " <> show own <> " names call " <> show i
  value -> parseData value
  where
  parseData :: A.Value -> Aeson.Parser NpmResult
  parseData = \case
    A.String "String" -> pure (ResultPrimitive NpmString)
    A.String "Number" -> pure (ResultPrimitive NpmNumber)
    A.String "Boolean" -> pure (ResultPrimitive NpmBoolean)
    A.Object o -> case KM.toList o of
      [("promise", inner)] -> ResultPromise <$> parseData inner
      [("union", members)] -> A.parseJSON members >>= \case
        [a, b] -> ResultUnion <$> parseData a <*> parseData b
        _ -> fail "expected a union of exactly two results"
      [("record", A.Object fields)] ->
        ResultRecord <$> traverse (\(key, field) -> (Key.toText key,) <$> parseData field) (KM.toList fields)
      _ -> fail $ "unsupported result " <> show (A.Object o)
    other -> fail $ "unsupported result " <> show other

-- | The PureScript type of a call result, annotated with the call's span.
-- Opaque results are the types @$NpmRef<i>@ of the given module.
resultType :: ModuleName -> SourceSpan -> NpmResult -> SourceType
resultType moduleName ss = go
  where
  ann = (ss, [])
  go = \case
    ResultPrimitive p -> TypeConstructor ann (primitiveConstructor p)
    ResultPromise r -> TypeApp ann (TypeConstructor ann npmPromiseType) (go r)
    ResultUnion a b -> TypeApp ann (TypeApp ann (TypeConstructor ann npmUnionType) (go a)) (go b)
    ResultRecord fields ->
      TypeApp ann (TypeConstructor ann C.Record) $
        foldr (\(key, r) row -> RCons ann (Label (mkString key)) (go r) row) (REmpty ann) fields
    ResultOpaque i ->
      TypeConstructor ann . Qualified (ByModuleName moduleName) . ProperName $ "$NpmRef" <> T.pack (show i)

primitiveType :: SourceType -> Maybe NpmPrimitive
primitiveType ty = case stripType ty of
  TypeConstructor _ name
    | name == C.Int -> Just NpmInt
    | name == C.Number -> Just NpmNumber
    | name == C.String -> Just NpmString
    | name == C.Boolean -> Just NpmBoolean
  _ -> Nothing

primitiveConstructor :: NpmPrimitive -> Qualified (ProperName 'TypeName)
primitiveConstructor = \case
  NpmInt -> C.Int
  NpmNumber -> C.Number
  NpmString -> C.String
  NpmBoolean -> C.Boolean

primitiveName :: NpmPrimitive -> Text
primitiveName = \case
  NpmInt -> "Int"
  NpmNumber -> "Number"
  NpmString -> "String"
  NpmBoolean -> "Boolean"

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

effectType :: Qualified (ProperName 'TypeName)
effectType = Qualified (ByModuleName (ModuleName "Effect")) (ProperName "Effect")

npmPromiseType :: Qualified (ProperName 'TypeName)
npmPromiseType = Qualified (ByModuleName (ModuleName "JS.Npm")) (ProperName "Promise")

npmUnionType :: Qualified (ProperName 'TypeName)
npmUnionType = Qualified (ByModuleName (ModuleName "JS.Npm")) (ProperName "JSUnion")

-- | Encode a worker request for the given absolute directory.
encodeNpmRequest :: FilePath -> [NpmImport] -> [A.Value] -> BL.ByteString
encodeNpmRequest directory imports calls = A.encode $ A.object $
  ["directory" .= directory]
    <> ["imports" .= map encodeImport imports | not (null imports)]
    <> ["calls" .= calls | not (null calls)]
    <> ["references" .= True | not (null calls)]
  where
  encodeImport i = A.object
    [ "specifier" .= i.npmSpecifier
    , "name" .= runIdent i.npmIdent
    , "args" .= map primitiveName i.npmArgs
    , "result" .= primitiveName i.npmResult
    ]

decodeLenient :: B.ByteString -> Text
decodeLenient = TE.decodeUtf8With TEE.lenientDecode

-- | Run @node worker@ with the given stdin, returning the exit code, stdout
-- and stderr as raw bytes, independently of the locale's encoding.
runWorker :: FilePath -> BL.ByteString -> IO (ExitCode, B.ByteString, B.ByteString)
runWorker worker input =
  withCreateProcess process $ \mIn mOut mErr ph ->
    case (mIn, mOut, mErr) of
      (Just hIn, Just hOut, Just hErr) -> do
        mapM_ (`hSetBinaryMode` True) [hIn, hOut, hErr]
        -- Drain both pipes while sending the request. A checker that exits
        -- early may close stdin. Prefer its stderr over a broken-pipe error.
        let send = BL.hPut hIn input `finally` hClose hIn
        (sent, (stdout, stderr)) <- concurrently
          (try send :: IO (Either IOException ()))
          (concurrently (B.hGetContents hOut) (B.hGetContents hErr))
        code <- waitForProcess ph
        case (code, sent) of
          (ExitSuccess, Left err) -> throwIO err
          _ -> pure (code, stdout, stderr)
      _ -> throwIO (userError "could not open pipes to the npm import checker")
  where
  process = (proc "node" ["--", worker])
    { std_in = CreatePipe
    , std_out = CreatePipe
    , std_err = CreatePipe
    }
