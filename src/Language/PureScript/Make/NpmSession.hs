-- | A lazy npm checker shared by one build or IDE server. It exits when this
-- process closes its input.
module Language.PureScript.Make.NpmSession
  ( NpmSession
  , newNpmSession
  , runNpmRequest
  ) where

import Prelude

import Control.Concurrent.MVar (MVar, newMVar, putMVar, takeMVar)
import Control.Exception (IOException, handle, mask, onException)
import Data.Aeson qualified as A
import Data.Bifunctor (first)
import Data.ByteString.Char8 qualified as B
import Data.ByteString.Lazy qualified as BL
import Data.Text (Text)
import Data.Text qualified as T
import System.Directory (getTemporaryDirectory)
import System.Environment (getEnvironment)
import System.FilePath ((</>))
import System.IO (Handle, hFlush)
import System.Process (CreateProcess(..), StdStream(..), createProcess, proc)

data NpmSession = NpmSession [String] (MVar (Maybe (Handle, Handle)))

-- | The worker script and its arguments.
newNpmSession :: [String] -> IO NpmSession
newNpmSession command = NpmSession command <$> newMVar Nothing

-- | Requests take turns. After a failure the next one starts a new worker, so
-- it can never read the reply to an earlier request.
runNpmRequest :: A.FromJSON a => NpmSession -> A.Value -> IO (Either Text a)
runNpmRequest (NpmSession command slot) request = handle failed $ mask $ \restore -> do
  running <- takeMVar slot
  (worker, reply) <- restore (exchange running) `onException` putMVar slot Nothing
  putMVar slot (Just worker)
  pure $ first T.pack (A.eitherDecodeStrict reply)
  where
  exchange running = do
    worker@(input, output) <- maybe launch pure running
    BL.hPut input (A.encode request <> "\n") >> hFlush input
    (worker,) <$> B.hGetLine output

  launch = do
    -- Node's own location for compiled scripts, unless the user chose another.
    scripts <- (</> "node-compile-cache") <$> getTemporaryDirectory
    environment <- (<> [("NODE_COMPILE_CACHE", scripts)]) <$> getEnvironment
    createProcess (proc "node" ("--experimental-import-meta-resolve" : command))
      { std_in = CreatePipe, std_out = CreatePipe, env = Just environment } >>= \case
        (Just input, Just output, _, _) -> pure (input, output)
        _ -> ioError (userError "no pipes")

  failed :: IOException -> IO (Either Text a)
  failed err = pure . Left $ "The npm checker stopped: " <> T.pack (show err)
