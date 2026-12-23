-- | Editor lookups of npm exports, for @complete@ and @type@ with @params.npm@.
module Language.PureScript.Ide.Npm
  ( NpmQuery
  , parseNpmQuery
  , findNpmCompletions
  ) where

import Protolude hiding (moduleName)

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
import System.FilePath ((</>), takeDirectory)

data NpmQuery = NpmQuery
  { npmModule :: P.ModuleName
  , npmPackage :: NpmPackage
  , npmSearch :: NpmSearch
  }

data NpmPackage
  = Imported P.ModuleName
  -- ^ The alias of an @import npm@ in the module
  | Specifier Text
  -- ^ A package that may not be imported yet

data NpmSearch
  = Exactly Text
  | StartingWith Text CompletionOptions

-- | Parse @params.npm@. @type@ has a @search@, while @complete@ has a prefix.
parseNpmQuery :: A.Object -> A.Object -> Aeson.Parser NpmQuery
parseNpmQuery params npm = NpmQuery
  <$> (P.moduleNameFromString <$> params .: "currentModule")
  <*> (Imported . P.moduleNameFromString <$> npm .: "alias" <|> Specifier <$> npm .: "specifier")
  <*> (params .:? "search" >>= maybe startingWith (pure . Exactly))
  where
  startingWith = StartingWith <$> npm .:? "prefix" .!= "" <*> params .:? "options" .!= defaultCompletionOptions

-- | A reply to a lookup. See npm-interop/protocol.ts.
newtype Symbols = Symbols (Either Text [NpmExport])

data NpmExport = NpmExport { name, signature, documentation :: Text, definedAt :: P.SourceSpan }

instance A.FromJSON Symbols where
  parseJSON = A.withObject "reply" $ \o -> o .:? "symbols" >>= \case
    Just symbols -> pure (Symbols (Right symbols))
    Nothing -> Symbols . Left . T.unlines <$> (o .: "errors" >>= traverse (.: "message"))

instance A.FromJSON NpmExport where
  parseJSON = A.withObject "symbol" $ \o ->
    NpmExport <$> o .: "name" <*> o .: "type" <*> o .: "documentation" <*> o .: "definedAt"

findNpmCompletions :: (Ide m, MonadError IdeError m) => NpmQuery -> m Success
findNpmCompletions NpmQuery{..} = do
  env <- ask
  session <- orFail "Start the IDE server with --npm-worker PATH to look up npm packages." (ideNpmSession env)
  loaded <- Map.lookup npmModule . fsModules <$> getFileState
  specifier <- case npmPackage of
    Specifier specifier -> pure specifier
    Imported alias ->
      orFail ("Module " <> P.runModuleName npmModule <> " has no npm import with alias " <> P.runModuleName alias <> " in its loaded source.") $
        head [specifier | Just (P.Module _ _ _ decls _, _) <- [loaded], P.NpmImportDeclaration _ specifier name <- decls, name == alias]
  let sourceFile = case loaded of
        Just (_, fp) | not (null fp) -> Just fp
        _ -> Nothing
  reply <- liftIO $ do
    directory <- makeAbsolute $ confOutputPath (ideConfiguration env) </> T.unpack (P.runModuleName npmModule)
    sourceDir <- traverse (makeAbsolute . takeDirectory) sourceFile
    runNpmRequest session $ A.object $
      ["tag" .= ("symbols" :: Text), "directory" .= directory, "specifier" .= specifier, "prefix" .= prefix]
        <> maybe [] (\dir -> ["sourceDirectory" .= dir]) sourceDir
  case reply of
    Right (Symbols (Right symbols)) -> pure . CompletionResult $ completion specifier <$> select symbols
    Right (Symbols (Left message)) -> throwError (GeneralError message)
    Left message -> throwError (GeneralError message)
  where
  (prefix, select) = case npmSearch of
    Exactly name' -> (name', filter ((== name') . name))
    StartingWith start options -> (start, maybe identity take (coMaxResults options))

  orFail message = maybe (throwError (GeneralError message)) pure

  completion specifier symbol = Completion
    { complModule = specifier
    , complIdentifier = symbol.name
    , complType = symbol.signature
    , complExpandedType = symbol.signature
    , complLocation = Just symbol.definedAt
    , complDocumentation = Just symbol.documentation
    , complExportedFrom = []
    , complDeclarationType = Just Value
    }
