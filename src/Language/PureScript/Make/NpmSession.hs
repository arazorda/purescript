-- | A lazy worker shared by one build or IDE server. The session serializes
-- requests and discards the worker on timeout, interruption or a bad reply.
module Language.PureScript.Make.NpmSession
  ( NpmSession
  , withNpmSession
  , withNpmSessionCache
  , runNpmRequest
  ) where

import Prelude

import Control.Concurrent (ThreadId, forkIO, killThread)
import Control.Concurrent.MVar (MVar, modifyMVar_, newEmptyMVar, newMVar, readMVar, swapMVar, tryPutMVar, withMVar)
import Control.Exception (IOException, bracket, catch, finally, mask_, onException, throwIO, try, uninterruptibleMask_)
import Control.Monad (unless, void)
import Data.Aeson qualified as A
import Data.Aeson.Types qualified as Aeson
import Data.ByteString qualified as B
import Data.ByteString.Char8 qualified as B8
import Data.ByteString.Lazy qualified as BL
import Data.IORef (IORef, atomicModifyIORef', newIORef, readIORef)
import Data.Text (Text)
import Data.Text qualified as T
import Data.Text.Encoding qualified as TE
import Data.Text.Encoding.Error (lenientDecode)
import System.Directory (makeAbsolute)
import System.Exit (ExitCode(..))
import System.IO (Handle, hClose, hFlush, hReady, hSetBinaryMode)
import System.Process (CreateProcess(..), ProcessHandle, StdStream(..), createProcess, getProcessExitCode, proc, terminateProcess, waitForProcess)
import System.Timeout (timeout)

data NpmSession = NpmSession
  { sessionLock :: MVar ()
    -- ^ Held for the whole of one request.
  , sessionSlot :: IORef Slot
    -- ^ Readable without the lock, so that ending the session can stop a
    -- worker that is busy with a request.
  , sessionArgs :: [String]
  }

data Slot = Open (Maybe Worker) | Closed

data Worker = Worker
  { workerPath :: FilePath
  , workerIn :: Handle
  , workerOut :: Handle
  , workerErr :: Handle
  , workerProcess :: ProcessHandle
  , workerStderr :: MVar (Bool, B.ByteString)
    -- ^ The last 'stderrLimit' bytes of stderr, and whether any were dropped.
  , workerStderrDone :: MVar ()
  , workerDrain :: ThreadId
  }

-- | Run an action with a session whose worker, if one started, is stopped
-- when the action returns or throws.
withNpmSession :: (NpmSession -> IO a) -> IO a
withNpmSession = withNpmSessionCache Nothing

-- | Like 'withNpmSession', but the worker may keep successful checks between
-- compilations in the given directory.
withNpmSessionCache :: Maybe FilePath -> (NpmSession -> IO a) -> IO a
withNpmSessionCache cache action = do
  args <- maybe (pure []) (fmap (\dir -> ["--cache-dir", dir]) . makeAbsolute) cache
  bracket (NpmSession <$> newMVar () <*> newIORef (Open Nothing) <*> pure args) close action
  where
  close session = do
    slot <- atomicModifyIORef' (sessionSlot session) (Closed,)
    case slot of
      Open (Just worker) -> retire worker
      _ -> pure ()

-- | Both callers encode a single JSON line. Parse the response once, under
-- the lock, so the next caller cannot reuse a worker with a broken protocol.
runNpmRequest :: NpmSession -> FilePath -> BL.ByteString -> (A.Object -> Aeson.Parser a) -> IO (Either Text a)
runNpmRequest session path request parse =
  withMVar (sessionLock session) (const send) `catch` failed
  where
  failed :: IOException -> IO (Either Text b)
  failed err = pure . Left $ "Could not run the npm checker " <> T.pack path <> ": " <> T.pack (show err)

  send = do
    worker <- current session path
    flip onException (stop session worker) $ do
      reply <- timeout (120 * 1000000) (exchange worker)
      case reply of
        Just (Right result) -> pure (Right result)
        Just (Left problem) -> stop session worker >> pure (Left problem)
        Nothing -> stop session worker >> pure (Left "The npm checker did not respond within two minutes.")

  exchange worker = do
    void $ swapMVar (workerStderr worker) (False, B.empty)
    -- If the worker died while we were writing, prefer its exit code and
    -- stderr to the broken-pipe error.
    void (try (BL.hPut (workerIn worker) (request <> "\n") >> hFlush (workerIn worker)) :: IO (Either IOException ()))
    line <- either (const B.empty) id <$> (try (B8.hGetLine (workerOut worker)) :: IO (Either IOException B.ByteString))
    case A.eitherDecodeStrict' line >>= Aeson.parseEither parse of
      Right result -> pure (Right result)
      Left err -> do
        code <- timeout 2000000 (waitForProcess (workerProcess worker))
        mapM_ (\_ -> timeout 1000000 (readMVar (workerStderrDone worker))) code
        bytes <- stderrTail worker
        let reason = case code of
              Just (ExitFailure n) -> "exited with code " <> T.pack (show n)
              _ -> "returned an invalid response: " <> T.pack err
        pure . Left . T.strip $ "The npm checker " <> reason <> "\n" <> TE.decodeUtf8With lenientDecode bytes

-- | The running worker, if it can take another request, or a new one.
current :: NpmSession -> FilePath -> IO Worker
current session path = readIORef (sessionSlot session) >>= \case
  Closed -> throwIO closedError
  Open Nothing -> launch session path
  Open (Just worker) -> do
    exited <- getProcessExitCode (workerProcess worker)
    pending <- try (hReady (workerOut worker)) :: IO (Either IOException Bool)
    case (exited, pending) of
      (Nothing, Right False) | workerPath worker == path -> pure worker
      _ -> stop session worker >> launch session path

-- | Start a worker and install it in the session, without leaking it to an
-- asynchronous exception or to a session that ended meanwhile.
launch :: NpmSession -> FilePath -> IO Worker
launch session path = mask_ $ do
  (Just hIn, Just hOut, Just hErr, ph) <- createProcess
    (proc "node" (["--experimental-import-meta-resolve", "--", path, "--stdio"] <> sessionArgs session))
      { std_in = CreatePipe, std_out = CreatePipe, std_err = CreatePipe }
  mapM_ (`hSetBinaryMode` True) [hIn, hOut, hErr]
  buffer <- newMVar (False, B.empty)
  done <- newEmptyMVar
  drain <- forkIO $ (void (try (collect hErr buffer) :: IO (Either IOException ()))) `finally` tryPutMVar done ()
  let worker = Worker path hIn hOut hErr ph buffer done drain
  installed <- atomicModifyIORef' (sessionSlot session) $ \case
    Closed -> (Closed, False)
    Open _ -> (Open (Just worker), True)
  unless installed $ retire worker >> throwIO closedError
  pure worker

-- | Keep the last 'stderrLimit' bytes of the worker's stderr.
collect :: Handle -> MVar (Bool, B.ByteString) -> IO ()
collect h buffer = do
  chunk <- B.hGetSome h 4096
  unless (B.null chunk) $ do
    modifyMVar_ buffer $ \(dropped, bytes) ->
      let combined = bytes <> chunk
          excess = B.length combined - stderrLimit
      in pure $! if excess > 0 then (True, B.copy (B.drop excess combined)) else (dropped, combined)
    collect h buffer

stderrTail :: Worker -> IO B.ByteString
stderrTail worker = do
  (dropped, bytes) <- readMVar (workerStderr worker)
  pure $ if dropped then B8.pack "[earlier output omitted]\n" <> bytes else bytes

-- | Forget a worker that this request was using, and stop it.
stop :: NpmSession -> Worker -> IO ()
stop session worker = do
  atomicModifyIORef' (sessionSlot session) $ \case
    Open _ -> (Open Nothing, ())
    Closed -> (Closed, ())
  retire worker

-- | Stop a worker and release its resources. Safe to repeat. Never blocks:
-- closing a handle waits for a thread still reading it, which ends once the
-- process does, so the handles are closed and the process reaped elsewhere.
retire :: Worker -> IO ()
retire worker = uninterruptibleMask_ $ do
  terminateProcess (workerProcess worker)
  void . forkIO $ do
    killThread (workerDrain worker)
    mapM_ (\h -> try (hClose h) :: IO (Either IOException ())) [workerIn worker, workerOut worker, workerErr worker]
    void (try (waitForProcess (workerProcess worker)) :: IO (Either IOException ExitCode))

closedError :: IOException
closedError = userError "The npm checker session is closed."

stderrLimit :: Int
stderrLimit = 64 * 1024
