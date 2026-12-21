module Token (makeToken) where

import Effect (Effect)
import Prelude (bind)
import npm "nanoid" as Id
import npm "zod" as Zod

makeToken :: Effect String
makeToken = do
  token <- Id.nanoid(10)
  schema <- Zod.string()
  schema.parse(token)
