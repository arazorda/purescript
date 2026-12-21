module Callbacks (echo, format) where

import Prelude (bind)
import Effect (Effect)
import npm "zod" as Zod

-- Zod supplies the type of text. PureScript checks the lambda again with it.
echo :: String -> Effect String
echo input = do
  schema <- Zod.string()
  same <- schema.transform(\text -> text)
  same.parse(input)

-- The effect runs when Zod calls the callback during parsing.
format :: (String -> Effect String) -> String -> Effect String
format decorate input = do
  schema <- Zod.string()
  decorated <- schema.transform(decorate)
  decorated.parse(input)
