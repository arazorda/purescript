-- | A Node checker shared by every module of one compilation.
--
-- The worker is started lazily, on the first request, as
--
-- > node --experimental-import-meta-resolve -- <worker> --stdio [--cache-dir <directory>]
--
-- where @--cache-dir@ names an absolute directory in which the worker may
-- keep successful checks between compilations ('withNpmSessionWithCache').
--
-- and exchanges newline-delimited JSON: one request per line on stdin, one
-- response per line on stdout. Requests from concurrent compiler threads are
-- serialized, so every response belongs to the request that was just sent.
--
-- A worker is discarded, and the next request starts a new one, whenever the
-- stream can no longer be trusted: the worker exited, answered with something
-- other than one JSON object, wrote more than one line, wrote output between
-- requests, or a request was interrupted by an exception (including
-- cancellation). The worker is always stopped when the session ends.
module Language.PureScript.Make.NpmSession
  ( NpmSession
  , withNpmSession
  , withNpmSessionWithCache
  , runNpmRequest
  ) where

import Prelude

import Control.Concurrent (ThreadId, forkIOWithUnmask, killThread, threadDelay)
import Control.Concurrent.MVar (MVar, modifyMVar_, newEmptyMVar, newMVar, putMVar, readMVar, swapMVar, takeMVar, tryPutMVar)
import Control.Exception (IOException, SomeException, bracket, finally, mask, mask_, throwIO, try, uninterruptibleMask_)
import Control.Monad (unless, void, when)
import Data.Aeson qualified as A
import Data.ByteString qualified as B
import Data.ByteString.Lazy qualified as BL
import Data.IORef (IORef, atomicModifyIORef', newIORef)
import Data.Unique (Unique, newUnique)
import Data.Word (Word8)
import System.Directory (makeAbsolute)
import System.Exit (ExitCode(..))
import System.IO (BufferMode(..), Handle, hClose, hFlush, hReady, hSetBinaryMode, hSetBuffering)
import System.Process (CreateProcess(..), ProcessHandle, StdStream(..), createProcess, getProcessExitCode, proc, terminateProcess, waitForProcess)
import System.Timeout (timeout)

-- | A lazily started checker process, shared by the threads of one
-- compilation.
data NpmSession = NpmSession
  { sessionState :: MVar State
    -- ^ Held for the whole of one request, which serializes requests.
  , sessionControl :: IORef Control
    -- ^ Readable without the lock, so that closing the session can stop a
    -- worker that is busy with a request.
  , sessionWorkerArgs :: [String]
    -- ^ Passed to every worker this session starts, after @--stdio@.
  }

data State = Idle | Running Worker | Closed

data Control = Control
  { controlClosing :: Bool
  , controlLive :: Maybe Worker
  }

data Worker = Worker
  { workerKey :: Unique
  , workerPath :: FilePath
  , workerIn :: Handle
  , workerOut :: Handle
  , workerErr :: Handle
  , workerProcess :: ProcessHandle
  , workerStderr :: MVar StderrTail
  , workerStderrDone :: MVar ()
  , workerStderrThread :: ThreadId
  }

-- | The most recent stderr output, and whether earlier output was dropped.
data StderrTail = StderrTail !Bool !B.ByteString

data Reply
  = Answer B.ByteString B.ByteString Bool
  -- ^ A response line, the stderr written meanwhile, and whether more output
  -- followed the line.
  | Exited ExitCode B.ByteString B.ByteString
  -- ^ The worker closed stdout before completing a line: its exit code, any
  -- partial line and its stderr.

data Line = Line B.ByteString Bool | EndOfOutput B.ByteString

-- | Run an action with a session whose worker, if one was started, is stopped
-- when the action returns or throws.
withNpmSession :: (NpmSession -> IO a) -> IO a
withNpmSession = withNpmSessionArgs []

-- | Like 'withNpmSession', but the worker may reuse successful checks that it
-- stored in the given directory during earlier compilations, and stores new
-- ones there. The path is made absolute here. Nothing is created until the
-- worker needs it, and no worker starts until the first request.
withNpmSessionWithCache :: FilePath -> (NpmSession -> IO a) -> IO a
withNpmSessionWithCache directory action = do
  absolute <- makeAbsolute directory
  withNpmSessionArgs ["--cache-dir", absolute] action

withNpmSessionArgs :: [String] -> (NpmSession -> IO a) -> IO a
withNpmSessionArgs args = bracket open close
  where
  open = NpmSession <$> newMVar Idle <*> newIORef (Control False Nothing) <*> pure args

  close session = mask_ $ do
    -- Stop a worker that may be busy with a request, so that the request
    -- ends and releases the lock.
    busy <- atomicModifyIORef' (sessionControl session) $ \c ->
      (c { controlClosing = True }, controlLive c)
    mapM_ (terminateProcess . workerProcess) busy
    state <- takeMVar (sessionState session)
    case state of
      Running worker -> retire session worker
      _ -> pure ()
    mapM_ (retire session) =<< takeLive session
    putMVar (sessionState session) Closed

-- | Send one request, which must be a single line of JSON, to the worker at
-- the given path, starting it if necessary. Returns the exit code, stdout and
-- stderr with the same meaning as a one-shot run of the worker:
--
-- * @(ExitSuccess, line, stderr)@ for a response line, which may not be valid
--   JSON. The caller decodes it.
-- * @(code, partial, stderr)@ when the worker exited unsuccessfully without
--   completing a response, where @code@ is its exit code.
--
-- Throws an 'IOException' when the worker cannot be started, the request
-- contains a newline, the response is oversized, late or incomplete, or
-- the session has been closed.
runNpmRequest :: NpmSession -> FilePath -> BL.ByteString -> IO (ExitCode, B.ByteString, B.ByteString)
runNpmRequest session path request = do
  when (BL.elem newline request) . throwIO $
    userError "An npm checker request must not contain a newline."
  mask $ \restore -> do
    state <- takeMVar (sessionState session)
    outcome <- try (restore (exchange session path request state))
    case outcome of
      Right (state', result) -> do
        putMVar (sessionState session) state'
        pure result
      Left (err :: SomeException) -> do
        -- The worker may still answer the interrupted request, so its next
        -- line could be mistaken for the reply to another one.
        mapM_ (retire session) =<< takeLive session
        putMVar (sessionState session) $ case state of
          Closed -> Closed
          _ -> Idle
        throwIO err

exchange
  :: NpmSession
  -> FilePath
  -> BL.ByteString
  -> State
  -> IO (State, (ExitCode, B.ByteString, B.ByteString))
exchange session path request = \case
  Closed -> throwIO closedError
  Idle -> start
  Running worker
    | workerPath worker /= path -> retire session worker >> start
    | otherwise -> do
        ready <- usable worker
        if ready then talk worker else retire session worker >> start
  where
  start = launch session path >>= talk

  talk worker = do
    -- A checker that keeps its pipes open but stops answering must not
    -- block every other module. Only charge time spent serving this batch.
    reply <- timeout requestTimeout (converse worker request) >>= maybe
      (throwIO $ userError "The npm checker did not respond within two minutes.")
      pure
    case reply of
      Answer line stderr stray
        | stray -> throwIO $ userError "Unexpected output after an npm checker response."
        | isJsonObject line -> pure (Running worker, (ExitSuccess, line, stderr))
        | otherwise -> do
            retire session worker
            pure (Idle, (ExitSuccess, line, stderr))
      Exited ExitSuccess _ _ -> throwIO $ userError "The npm checker closed stdout before completing its response."
      Exited code partial stderr -> do
        retire session worker
        pure (Idle, (code, partial, stderr))

-- | A running worker can take another request when it has not exited and has
-- written nothing since its last response.
usable :: Worker -> IO Bool
usable worker = do
  exited <- getProcessExitCode (workerProcess worker)
  pending <- try (hReady (workerOut worker)) :: IO (Either IOException Bool)
  pure $ case (exited, pending) of
    (Nothing, Right False) -> True
    _ -> False

converse :: Worker -> BL.ByteString -> IO Reply
converse worker request = do
  void $ swapMVar (workerStderr worker) emptyTail
  -- A worker that has exited closes its stdin. Its exit code and stderr then
  -- explain the failure better than a broken pipe.
  void (try send :: IO (Either IOException ()))
  line <- readLine (workerOut worker)
  case line of
    Line bytes stray -> do
      stderr <- readTail worker
      pure (Answer bytes stderr stray)
    EndOfOutput partial -> do
      -- Let the drain collect the last of stderr before reporting it.
      void . timeout 2000000 $ readMVar (workerStderrDone worker)
      code <- waitExit (workerProcess worker)
      Exited code partial <$> readTail worker
  where
  send = do
    BL.hPut (workerIn worker) request
    B.hPut (workerIn worker) (B.singleton newline)
    hFlush (workerIn worker)

-- | Read up to the next newline, or to the end of output.
readLine :: Handle -> IO Line
readLine h = go 0 []
  where
  go :: Int -> [B.ByteString] -> IO Line
  go size chunks = do
    chunk <- B.hGetSome h 65536
    if B.null chunk
      then pure . EndOfOutput . B.concat $ reverse chunks
      else case B.elemIndex newline chunk of
        Just i ->
          pure $ Line (B.concat (reverse (B.take i chunk : chunks))) (B.length chunk > i + 1)
        Nothing
          | size' > responseLimit -> throwIO $
              userError "The npm checker's response exceeded the size limit."
          | otherwise -> go size' (chunk : chunks)
          where
          size' = size + B.length chunk

launch :: NpmSession -> FilePath -> IO Worker
launch session path = mask_ $ do
  (mIn, mOut, mErr, ph) <- createProcess (proc "node" (["--experimental-import-meta-resolve", "--", path, "--stdio"] <> sessionWorkerArgs session))
    { std_in = CreatePipe
    , std_out = CreatePipe
    , std_err = CreatePipe
    }
  case (mIn, mOut, mErr) of
    (Just hIn, Just hOut, Just hErr) -> do
      mapM_ (`hSetBinaryMode` True) [hIn, hOut, hErr]
      hSetBuffering hIn (BlockBuffering Nothing)
      buffer <- newMVar emptyTail
      done <- newEmptyMVar
      thread <- forkIOWithUnmask $ \unmask ->
        void (try (unmask (drain hErr buffer)) :: IO (Either IOException ()))
          `finally` tryPutMVar done ()
      key <- newUnique
      let worker = Worker key path hIn hOut hErr ph buffer done thread
      registered <- atomicModifyIORef' (sessionControl session) $ \c ->
        if controlClosing c
          then (c, False)
          else (c { controlLive = Just worker }, True)
      unless registered $ do
        retire session worker
        throwIO closedError
      pure worker
    _ -> do
      terminateProcess ph
      throwIO $ userError "Could not open pipes to the npm checker."

-- | Stop a worker and release its resources. Safe to repeat.
retire :: NpmSession -> Worker -> IO ()
retire session worker = uninterruptibleMask_ $ do
  atomicModifyIORef' (sessionControl session) $ \c ->
    if fmap workerKey (controlLive c) == Just (workerKey worker)
      then (c { controlLive = Nothing }, ())
      else (c, ())
  terminateProcess (workerProcess worker)
  killThread (workerStderrThread worker)
  mapM_ closeQuietly [workerIn worker, workerOut worker, workerErr worker]
  -- Reap the process without waiting for it here.
  void $ forkIOWithUnmask $ \unmask ->
    void (try (unmask (waitForProcess (workerProcess worker))) :: IO (Either IOException ExitCode))
  where
  closeQuietly h = void (try (hClose h) :: IO (Either IOException ()))

takeLive :: NpmSession -> IO (Maybe Worker)
takeLive session = atomicModifyIORef' (sessionControl session) $ \c ->
  (c { controlLive = Nothing }, controlLive c)

-- | Wait briefly for a worker that closed stdout to exit, then stop it.
waitExit :: ProcessHandle -> IO ExitCode
waitExit ph = go (50 :: Int)
  where
  go n = getProcessExitCode ph >>= \case
    Just code -> pure code
    Nothing
      | n <= 0 -> terminateProcess ph >> waitForProcess ph
      | otherwise -> threadDelay 100000 >> go (n - 1)

-- | Keep the last 'stderrLimit' bytes of the worker's stderr.
drain :: Handle -> MVar StderrTail -> IO ()
drain h buffer = loop
  where
  loop = do
    chunk <- B.hGetSome h 4096
    unless (B.null chunk) $ do
      modifyMVar_ buffer $ \tailBytes -> pure $! append chunk tailBytes
      loop

  append chunk (StderrTail truncated bytes) =
    let combined = bytes <> chunk
        excess = B.length combined - stderrLimit
    in if excess > 0
      then StderrTail True (B.copy (B.drop excess combined))
      else StderrTail truncated combined

readTail :: Worker -> IO B.ByteString
readTail worker = do
  StderrTail truncated bytes <- readMVar (workerStderr worker)
  pure $ if truncated then "[earlier output omitted]\n" <> bytes else bytes

isJsonObject :: B.ByteString -> Bool
isJsonObject bytes = case A.decodeStrict' bytes :: Maybe A.Value of
  Just (A.Object _) -> True
  _ -> False

emptyTail :: StderrTail
emptyTail = StderrTail False B.empty

closedError :: IOException
closedError = userError "The npm checker session is closed."

newline :: Word8
newline = 10

requestTimeout :: Int
requestTimeout = 120 * 1000000

stderrLimit :: Int
stderrLimit = 64 * 1024

responseLimit :: Int
responseLimit = 256 * 1024 * 1024
