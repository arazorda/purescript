module JS.Npm (Promise, JSUnion) where

-- Opaque handles preserve the original JavaScript value. Neither type
-- provides a way to assume which branch a computation will return.
foreign import data Promise :: Type -> Type
type role Promise nominal

foreign import data JSUnion :: Type -> Type -> Type
type role JSUnion nominal nominal
