module Example (makeId) where

import Effect (Effect)

foreign import nanoid :: Int -> Effect String

makeId :: Effect String
makeId = nanoid 10
