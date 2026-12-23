module Direct where

import Control.Promise (Promise)
import Data.Either (Either)
import Effect (Effect)
import npm "marked" as Marked

render :: String -> Effect String
render input = Marked.parse(input, { async: false })

renderAsync :: String -> Effect (Promise String)
renderAsync input = Marked.parse(input, { async: true, breaks: true })

renderWith :: Boolean -> String -> Effect (Either String (Promise String))
renderWith flag input = Marked.parse(input, { async: flag })

renderDefault :: String -> Effect (Either String (Promise String))
renderDefault input = Marked.parse(input)
