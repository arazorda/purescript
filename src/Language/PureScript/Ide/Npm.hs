-- |
-- npm symbol lookups for the @complete@ and @type@ commands.
--
-- A request carries @params.npm@, either @{ alias }@ for an
-- @import npm "pkg" as Alias@ declaration of the current module, as loaded
-- from source, or @{ specifier }@ for a package that is not imported yet. The
-- npm checker answers
--
-- > { directory, symbols: { specifier, prefix?, identifier?, limit } }
--
-- with @{ symbols: [{ name, type, documentation?, definedAt? }] }@ or
-- @{ error }@, resolving the package from the current module's output
-- directory, as the compiler does.
module Language.PureScript.Ide.Npm
  ( NpmQuery
  , parseNpmQuery
  , findNpmCompletions
  ) where

import Protolude hiding (moduleName)

import Control.Monad.Fail (fail)
import Data.Aeson ((.!=), (.:), (.:?), (.=))
import Data.Aeson qualified as A
import Data.Aeson.Types qualified as Aeson
import Data.Map qualified as Map
import Data.Text qualified as T
import Language.PureScript qualified as P
import Language.PureScript.Ide.Completion (CompletionOptions(..), defaultCompletionOptions)
import Language.PureScript.Ide.Error (IdeError(..))
import Language.PureScript.Ide.Filter.Declaration (DeclarationType(Value))
import Language.PureScript.Ide.State (getFileState)
import Language.PureScript.Ide.Types (Completion(..), Ide, IdeConfiguration(..), IdeEnvironment(..), IdeFileState(..), Success(..))
import Language.PureScript.Make.NpmSession (runNpmRequest)
import System.Directory (makeAbsolute)
import System.FilePath ((</>), normalise)

data NpmName = NamePrefix Text | ExactName Text deriving (Show, Eq)

data NpmQuery = NpmQuery
  { npmModule :: P.ModuleName
  , npmTarget :: Either P.ModuleName Text
    -- ^ The alias of an @import npm@ of the current module, or a specifier.
  , npmName :: NpmName
  , npmLimit :: Int
  } deriving (Show, Eq)

-- | Parse @params.npm@ of @complete@, or of @type@ with its search. The
-- checker would exit on a malformed request, so validate everything here.
parseNpmQuery :: Maybe Text -> A.Object -> A.Value -> Aeson.Parser NpmQuery
parseNpmQuery search params = A.withObject "npm" $ \o -> do
  current <- params .:? "currentModule" >>= maybe (fail "npm lookups require currentModule") (moduleName "currentModule")
  alias <- o .:? "alias"
  specifier <- o .:? "specifier"
  target <- case (alias, specifier) of
    (Just name, Nothing) -> Left <$> moduleName "npm.alias" name
    (Nothing, Just package) | not (T.null package) -> pure (Right package)
    _ -> fail "npm requires either an alias or a non-empty specifier"
  prefix <- o .:? "prefix"
  limit <- o .:? "limit" .!= 100
  unless (limit >= 1 && limit <= 500) $ fail "npm.limit must be an integer between 1 and 500"
  case search of
    Nothing -> do
      -- Apply the editor's ordinary maxResults before requesting descriptions.
      maxResults <- coMaxResults <$> params .:? "options" .!= defaultCompletionOptions
      pure $ NpmQuery current target (NamePrefix (fromMaybe "" prefix)) (maybe limit (min limit) maxResults)
    Just name
      | isJust prefix -> fail "npm.prefix applies to complete. The type command looks up its search exactly."
      | T.null name -> fail "The type command requires a non-empty search."
      | otherwise -> pure $ NpmQuery current target (ExactName name) limit
  where
  -- Module names become directories inside the output directory, so they
  -- must be dot-separated proper names.
  moduleName field text
    | all validSegment (T.splitOn "." text) = pure (P.moduleNameFromString text)
    | otherwise = fail (field <> " is not a valid module name: " <> T.unpack text)
  validSegment segment = case T.uncons segment of
    Just (initial, rest) -> isUpper initial && T.all (\c -> isAlphaNum c || c == '_' || c == '\'') rest
    Nothing -> False

-- | Look up npm symbols, by prefix for @complete@ or by exact name for @type@.
findNpmCompletions :: (Ide m, MonadError IdeError m) => NpmQuery -> m Success
findNpmCompletions NpmQuery{..}
  | npmLimit <= 0 = pure (CompletionResult [])
  | otherwise = do
      env <- ask
      (workerPath, session) <- maybe (failWith "npm lookups are disabled. Start the IDE server with --npm-worker PATH.") pure (ideNpmWorker env)
      specifier <- either resolveAlias pure npmTarget
      directory <- liftIO . fmap normalise . makeAbsolute $
        confOutputPath (ideConfiguration env) </> T.unpack (P.runModuleName npmModule)
      let request = A.encode $ A.object
            [ "directory" .= directory
            , "symbols" .= A.object
                [ "specifier" .= specifier
                , case npmName of
                    NamePrefix prefix -> "prefix" .= prefix
                    ExactName name -> "identifier" .= name
                , "limit" .= npmLimit
                ]
            ]
      outcome <- liftIO $ runNpmRequest session workerPath request (response specifier)
      case outcome of
        Left message -> failWith message
        Right (Left message) -> failWith $ "npm package \"" <> specifier <> "\": " <> message
        Right (Right completions) -> pure (CompletionResult completions)
  where
  failWith :: MonadError IdeError m => Text -> m a
  failWith = throwError . GeneralError

  -- The package of an alias, as last loaded from the module's source file.
  resolveAlias alias = do
    modules <- fsModules <$> getFileState
    case Map.lookup npmModule modules of
      Nothing -> failWith $ "Module " <> P.runModuleName npmModule
        <> " is not loaded. Load or rebuild it, or pass npm.specifier for an unsaved import."
      Just (P.Module _ _ _ decls _, _) ->
        maybe (failWith $ "Module " <> P.runModuleName npmModule <> " has no npm import with alias " <> P.runModuleName alias <> ".") pure $
          listToMaybe [ specifier | P.NpmImportDeclaration _ specifier name <- decls, name == alias ]

  response :: Text -> A.Object -> Aeson.Parser (Either Text [Completion])
  response specifier o =
    o .:? "error" >>= maybe (Right <$> (traverse (symbol specifier) =<< o .: "symbols")) (pure . Left)

  symbol specifier = A.withObject "symbol" $ \o -> do
    name <- o .: "name"
    type' <- o .: "type"
    documentation <- o .:? "documentation"
    location <- o .:? "definedAt"
    pure Completion
      { complModule = specifier
      , complIdentifier = name
      , complType = type'
      , complExpandedType = type'
      , complLocation = location
      , complDocumentation = documentation
      , complExportedFrom = []
      , complDeclarationType = Just Value
      }
