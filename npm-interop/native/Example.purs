module Example (makeId) where

import Effect (Effect)

foreign import nanoid from "nanoid" :: Int -> Effect String

makeId :: Effect String
makeId = nanoid 10
