module JS.Npm.Async (Reason, attempt, observe) where

import Control.Promise (Promise)
import Data.Unit (Unit)
import Effect (Effect)

-- JavaScript can throw or reject with any value, including null.
foreign import data Reason :: Type

-- Catch only exceptions from running the action, including synchronous
-- callbacks invoked inside it. Exceptions from the handlers propagate.
foreign import attempt
  :: forall a
   . Effect a
  -> { onSuccess :: a -> Effect Unit, onThrow :: Reason -> Effect Unit }
  -> Effect Unit

-- Start the action and return an idempotent cancellation effect. Exactly one
-- handler wins. Cancellation stops observation. To also stop the underlying
-- operation, perform its cleanup (e.g. abort) in onCancel.
foreign import observe
  :: forall a
   . Effect (Promise a)
  -> { onSuccess :: a -> Effect Unit
     , onThrow :: Reason -> Effect Unit
     , onReject :: Reason -> Effect Unit
     , onCancel :: Effect Unit
     }
  -> Effect (Effect Unit)
