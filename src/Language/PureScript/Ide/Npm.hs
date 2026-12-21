-- |
-- npm symbol lookups for the @complete@ and @type@ commands.
--
-- A request carries @params.npm@, either @{ alias }@ for an
-- @import npm "pkg" as Alias@ declaration of the current module, as loaded
-- from source, or @{ specifier }@ for a package that is not imported yet. The
-- npm checker answers
--
-- > { directory, symbols: { specifier, prefix?, identifier?, limit? } }
--
-- with @{ symbols: [{ name, type, documentation?, definedAt? }] }@ or
-- @{ error }@, resolving the package from the current module's output
-- directory, as the compiler does.
module Language.PureScript.Ide.Npm
  ( NpmQuery(..)
  , NpmTarget(..)
  , parseNpmQuery
  , parseNpmCurrentModule
  , limitNpmQuery
  , findNpmCompletions
  ) where

import Protolude

import Control.Monad.Fail (fail)
import Data.Aeson ((.:), (.:?), (.=))
import Data.Aeson qualified as A
import Data.Aeson.Types qualified as Aeson
import Data.Map qualified as Map
import Data.Text qualified as T
import Data.Text.Encoding qualified as TE
import Data.Text.Encoding.Error qualified as TEE
import Language.PureScript qualified as P
import Language.PureScript.Ide.Error (IdeError(..))
import Language.PureScript.Ide.Filter.Declaration (DeclarationType(Value))
import Language.PureScript.Ide.State (getFileState)
import Language.PureScript.Ide.Types (Completion(..), Ide, IdeConfiguration(..), IdeEnvironment(..), IdeFileState(..), Success(..))
import Language.PureScript.Make.NpmSession (runNpmRequest)
import System.Directory (makeAbsolute)
import System.FilePath ((</>), normalise)

-- | Where the symbols come from.
data NpmTarget
  = NpmAlias P.ModuleName
  -- ^ The alias of an @import npm@ declaration in the current module.
  | NpmPackage Text
  -- ^ A package specifier, for imports that are not saved yet.
  deriving (Show, Eq)

data NpmQuery = NpmQuery
  { npmQueryTarget :: NpmTarget
  , npmQueryPrefix :: Maybe Text
  , npmQueryLimit :: Maybe Int
  } deriving (Show, Eq)

data NpmSymbol = NpmSymbol
  { npmSymbolName :: Text
  , npmSymbolType :: Text
  , npmSymbolDocumentation :: Maybe Text
  , npmSymbolDefinedAt :: Maybe P.SourceSpan
  }

defaultLimit, maxLimit :: Int
defaultLimit = 100
maxLimit = 500

-- | Parse @params.npm@: exactly one of @alias@ and @specifier@, with an
-- optional case-sensitive @prefix@ and a @limit@ between 1 and 500.
parseNpmQuery :: A.Value -> Aeson.Parser NpmQuery
parseNpmQuery = A.withObject "npm" $ \o -> do
  alias <- o .:? "alias"
  specifier <- o .:? "specifier"
  target <- case (alias, specifier) of
    (Just _, Just _) -> fail "npm takes an alias or a specifier, not both"
    (Nothing, Nothing) -> fail "npm requires an alias or a specifier"
    (Just name, Nothing) ->
      maybe (fail ("npm.alias is not a valid module name: " <> T.unpack name)) (pure . NpmAlias) (validModuleName name)
    (Nothing, Just package)
      | T.null package -> fail "npm.specifier must not be empty"
      | otherwise -> pure (NpmPackage package)
  prefix <- o .:? "prefix"
  limit <- o .:? "limit"
  for_ limit $ \n ->
    unless (n >= 1 && n <= maxLimit) $
      fail ("npm.limit must be an integer between 1 and " <> show maxLimit)
  pure (NpmQuery target prefix limit)

-- Apply the editor's ordinary maxResults before requesting descriptions.
limitNpmQuery :: Maybe Int -> NpmQuery -> NpmQuery
limitNpmQuery Nothing query = query
limitNpmQuery (Just n) query =
  query { npmQueryLimit = Just (min n (fromMaybe defaultLimit (npmQueryLimit query))) }

-- | npm lookups need the current module, to find its imports and its output
-- directory.
parseNpmCurrentModule :: A.Object -> Aeson.Parser P.ModuleName
parseNpmCurrentModule params = do
  name <- params .:? "currentModule"
  case name of
    Nothing -> fail "npm lookups require currentModule"
    Just text ->
      maybe (fail ("currentModule is not a valid module name: " <> T.unpack text)) pure (validModuleName text)

-- | A module name made of dot-separated proper names. These are safe to use
-- as a directory name inside the output directory.
validModuleName :: Text -> Maybe P.ModuleName
validModuleName text
  | all validSegment (T.splitOn "." text) = Just (P.moduleNameFromString text)
  | otherwise = Nothing
  where
  validSegment segment = case T.uncons segment of
    Just (initial, rest) -> isUpper initial && T.all (\c -> isAlphaNum c || c == '_' || c == '\'') rest
    Nothing -> False

-- | Look up npm symbols, by prefix for @complete@ or by exact identifier for
-- @type@.
findNpmCompletions
  :: (Ide m, MonadError IdeError m)
  => P.ModuleName
  -> NpmQuery
  -> Maybe Text
  -> m Success
findNpmCompletions _ query Nothing | maybe False (<= 0) (npmQueryLimit query) = pure (CompletionResult [])
findNpmCompletions currentModule query identifier = do
  worker <- ideNpmWorker <$> ask
  (workerPath, session) <- maybe (throwError disabled) pure worker
  specifier <- resolveSpecifier currentModule (npmQueryTarget query)
  directory <- moduleOutputDirectory currentModule
  outcome <- liftIO . try $ runNpmRequest session workerPath (encodeRequest directory specifier)
  case outcome of
    Left (err :: IOException) ->
      throwError . GeneralError $ "Could not run the npm checker: " <> show err
    Right (ExitFailure code, _, errOutput) ->
      throwError . GeneralError $ "The npm checker exited with code " <> show code <> "." <> describe errOutput
    Right (ExitSuccess, output, errOutput) ->
      case A.eitherDecodeStrict' output >>= Aeson.parseEither response of
        Left err ->
          throwError . GeneralError $ "The npm checker returned an invalid response: " <> T.pack err <> describe errOutput
        Right (Left message) ->
          throwError . GeneralError $ "npm package \"" <> specifier <> "\": " <> message
        Right (Right symbols) ->
          pure . CompletionResult . map (toCompletion specifier) . take limit $
            filter (\s -> maybe True (== npmSymbolName s) identifier) symbols
  where
  limit = fromMaybe defaultLimit (npmQueryLimit query)

  disabled = GeneralError "npm lookups are disabled. Start the IDE server with --npm-worker PATH."

  encodeRequest :: FilePath -> Text -> LByteString
  encodeRequest directory specifier = A.encode $ A.object
    [ "directory" .= directory
    , "symbols" .= A.object (catMaybes
        [ Just ("specifier" .= specifier)
        , ("identifier" .=) <$> identifier
          -- The checker accepts only one of identifier and prefix.
        , if isJust identifier then Nothing else ("prefix" .=) <$> npmQueryPrefix query
        , Just ("limit" .= limit)
        ])
    ]

  response :: A.Value -> Aeson.Parser (Either Text [NpmSymbol])
  response = A.withObject "response" $ \o -> do
    err <- o .:? "error"
    case err of
      Just message -> pure (Left message)
      Nothing -> Right <$> (traverse symbol =<< o .: "symbols")

  symbol :: A.Value -> Aeson.Parser NpmSymbol
  symbol = A.withObject "symbol" $ \o -> do
    name <- o .: "name"
    when (T.null name) $ fail "a symbol has an empty name"
    NpmSymbol name <$> o .: "type" <*> o .:? "documentation" <*> o .:? "definedAt"

  describe :: ByteString -> Text
  describe bytes = case T.strip (TE.decodeUtf8With TEE.lenientDecode bytes) of
    "" -> ""
    text -> "\n" <> text

-- | Find the package of an alias among the current module's npm imports, as
-- last loaded from its source file.
resolveSpecifier :: (Ide m, MonadError IdeError m) => P.ModuleName -> NpmTarget -> m Text
resolveSpecifier _ (NpmPackage specifier) = pure specifier
resolveSpecifier currentModule (NpmAlias alias) = do
  modules <- fsModules <$> getFileState
  case Map.lookup currentModule modules of
    Nothing -> throwError . GeneralError $
      "Module " <> P.runModuleName currentModule
        <> " is not loaded. Load or rebuild it, or pass npm.specifier for an unsaved import."
    Just (P.Module _ _ _ decls _, _) -> do
      let imports = [ (name, specifier) | P.NpmImportDeclaration _ specifier name <- decls ]
      case ordNub [ specifier | (name, specifier) <- imports, name == alias ] of
        [specifier] -> pure specifier
        [] -> throwError . GeneralError $
          "Module " <> P.runModuleName currentModule <> " has no npm import with alias "
            <> P.runModuleName alias <> "."
            <> case ordNub (map (P.runModuleName . fst) imports) of
                 [] -> " It has no npm imports. Pass npm.specifier for an unsaved import."
                 known -> " Known npm aliases: " <> T.intercalate ", " known <> "."
        specifiers -> throwError . GeneralError $
          "The npm alias " <> P.runModuleName alias <> " in module " <> P.runModuleName currentModule
            <> " is ambiguous. It names " <> T.intercalate ", " (map (\s -> "\"" <> s <> "\"") specifiers) <> "."

-- | The absolute output directory of a module, where the compiler resolves
-- its npm packages.
moduleOutputDirectory :: Ide m => P.ModuleName -> m FilePath
moduleOutputDirectory currentModule = do
  outputPath <- confOutputPath . ideConfiguration <$> ask
  liftIO $ normalise <$> makeAbsolute (outputPath </> T.unpack (P.runModuleName currentModule))

toCompletion :: Text -> NpmSymbol -> Completion
toCompletion specifier s = Completion
  { complModule = specifier
  , complIdentifier = npmSymbolName s
  , complType = npmSymbolType s
  , complExpandedType = npmSymbolType s
  , complLocation = npmSymbolDefinedAt s
  , complDocumentation = npmSymbolDocumentation s
  , complExportedFrom = []
  , complDeclarationType = Just Value
  }
