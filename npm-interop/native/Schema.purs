module Schema (validate, validateBound) where

import Prelude (bind)
import Effect (Effect)
import npm "zod" as Zod

validate :: { name :: String } -> Effect { name :: String }
validate input = do
  schema <- Zod.object({ name: Zod.string() })
  schema.parse(input)

-- A schema constructed earlier in the block can also be reused.
validateBound :: { name :: String, active :: Boolean } -> Effect { name :: String, active :: Boolean }
validateBound input = do
  name <- Zod.string()
  schema <- Zod.object({ name, active: Zod.boolean() })
  schema.parse(input)
