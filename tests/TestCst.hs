module TestCst where

import Prelude

import Control.Monad (when, forM_)
import Data.Foldable (toList)
import Data.List (intercalate)
import Data.List.NonEmpty qualified as NE
import Data.Maybe (fromMaybe)
import Data.Text (Text)
import Data.Text qualified as Text
import Data.Text.Encoding qualified as Text
import Data.Text.IO qualified as Text
import Test.Hspec (Spec, describe, expectationFailure, it, runIO, shouldBe, specify)
import Test.QuickCheck (Arbitrary(..), Gen, Testable(..), arbitrarySizedNatural, arbitraryUnicodeChar, discard, elements, frequency, listOf, listOf1, oneof, resize)
import TestUtils (getTestFiles, goldenVsString)
import Text.Read (readMaybe)
import Language.PureScript.AST qualified as AST
import Language.PureScript.CST qualified as CSTP
import Language.PureScript.CST.Errors as CST
import Language.PureScript.CST.Lexer as CST
import Language.PureScript.CST.Print as CST
import Language.PureScript.CST.Types (SourceToken(..), Token(..))
import Language.PureScript.CST.Types qualified as CSTT
import Language.PureScript.Names qualified as N
import Language.PureScript.PSString (mkString)
import System.FilePath (takeBaseName, replaceExtension)

spec :: Spec
spec = do
  layoutSpec
  literalsSpec
  npmForeignImportSpec
  npmImportSpec
  npmCallSpec
  npmMethodCallSpec

layoutSpec :: Spec
layoutSpec = do
  pursFiles <- runIO $ concat <$> getTestFiles "layout"
  describe "Layout golden tests" $ do
    forM_ pursFiles $ \file ->
      it (takeBaseName file) $
        goldenVsString
          (replaceExtension file ".out")
          (Text.encodeUtf8 <$> runLexer file)
  where
  runLexer file = do
    src <- Text.readFile file
    case sequence $ CST.lex src of
      Left (_, err) ->
        pure $ Text.pack $ CST.prettyPrintError err
      Right toks -> do
        pure $ CST.printTokens toks

literalsSpec :: Spec
literalsSpec = describe "Literals" $ do
  testProperty "Integer" $
    checkTok checkReadNum (\case TokInt _ a -> Just a; _ -> Nothing) . unInt
  testProperty "Hex" $
    checkTok checkReadNum (\case TokInt _ a -> Just a; _ -> Nothing) . unHex
  testProperty "Number" $
    checkTok checkReadNum (\case TokNumber _ a -> Just a; _ -> Nothing) . unFloat
  testProperty "Exponent" $
    checkTok checkReadNum (\case TokNumber _ a -> Just a; _ -> Nothing) . unExponent

  testProperty "Integer (round trip)" $ roundTripTok . unInt
  testProperty "Hex (round trip)" $ roundTripTok . unHex
  testProperty "Number (round trip)" $ roundTripTok . unFloat
  testProperty "Exponent (round trip)" $ roundTripTok . unExponent
  testProperty "Char (round trip)" $ roundTripTok . unChar
  testProperty "String (round trip)" $ roundTripTok . unString
  testProperty "Raw String (round trip)" $ roundTripTok . unRawString

  where
  testProperty name test = specify name (property test)

readTok' :: String -> Text -> Gen SourceToken
readTok' failMsg t = case CST.lex t of
  Right tok : _ ->
    pure tok
  Left (_, err) : _ ->
    error $ failMsg <> ": " <> CST.prettyPrintError err
  [] ->
    error "Empty token stream"

readTok :: Text -> Gen SourceToken
readTok = readTok' "Failed to parse"

checkTok
  :: (Text -> a -> Gen Bool)
  -> (Token -> Maybe a)
  -> Text
  -> Gen Bool
checkTok p f t = do
  SourceToken _ tok <- readTok t
  case f tok of
    Just a  -> p t a
    Nothing -> error $ "Failed to lex correctly: " <> show tok

roundTripTok :: Text -> Gen Bool
roundTripTok t = do
  tok <- readTok t
  let t' = CST.printTokens [tok]
  tok' <- readTok' "Failed to re-parse" t'
  pure $ tok == tok'

checkReadNum :: (Eq a, Read a) => Text -> a -> Gen Bool
checkReadNum t a = do
  let
    chs = case Text.unpack $ Text.replace ".e" ".0e" $ Text.replace "_" "" t of
      chs' | last chs' == '.' -> chs' <> "0"
      chs' -> chs'
  case (== a) <$> readMaybe chs of
    Just a' -> pure a'
    Nothing -> error "Failed to `read`"

newtype PSSourceInt = PSSourceInt { unInt :: Text }
  deriving (Show, Eq)

instance Arbitrary PSSourceInt where
  arbitrary = resize 16 genInt

newtype PSSourceFloat = PSSourceFloat { unFloat :: Text }
  deriving (Show, Eq)

instance Arbitrary PSSourceFloat where
  arbitrary = resize 16 genFloat

newtype PSSourceExponent = PSSourceExponent { unExponent :: Text }
  deriving (Show, Eq)

instance Arbitrary PSSourceExponent where
  arbitrary = PSSourceExponent <$> do
    floatPart <- unFloat <$> resize 5 genFloat
    signPart <- fromMaybe "" <$> elements [ Just "+", Just "-", Nothing ]
    expPart <- unInt <$> resize 1 genInt
    pure $ floatPart <> "e" <> signPart <> expPart

newtype PSSourceHex = PSSourceHex { unHex :: Text }
  deriving (Show, Eq)

instance Arbitrary PSSourceHex where
  arbitrary = resize 16 genHex

newtype PSSourceChar = PSSourceChar { unChar :: Text }
  deriving (Show, Eq)

instance Arbitrary PSSourceChar where
  arbitrary = genChar

newtype PSSourceString = PSSourceString { unString :: Text }
  deriving (Show, Eq)

instance Arbitrary PSSourceString where
  arbitrary = resize 256 genString

newtype PSSourceRawString = PSSourceRawString { unRawString :: Text }
  deriving (Show, Eq)

instance Arbitrary PSSourceRawString where
  arbitrary = resize 256 genRawString

genInt :: Gen PSSourceInt
genInt = PSSourceInt . Text.pack <$> do
  (:) <$> nonZeroChar
      <*> listOf numChar

genFloat :: Gen PSSourceFloat
genFloat = PSSourceFloat <$> do
  intPart <- unInt <$> genInt
  floatPart <- Text.pack <$> listOf1 numChar
  pure $ intPart <> "." <> floatPart

genHex :: Gen PSSourceHex
genHex = PSSourceHex <$> do
  nums <- listOf1 hexDigit
  pure $ "0x" <> Text.pack nums

genChar :: Gen PSSourceChar
genChar = PSSourceChar <$> do
  ch <- resize 0xFFFF arbitrarySizedNatural >>= (genStringChar '\'' . toEnum)
  pure $ "'" <> ch <> "'"

genString :: Gen PSSourceString
genString = PSSourceString <$> do
  chs <- listOf $ arbitraryUnicodeChar >>= genStringChar '"'
  pure $ "\"" <> Text.concat chs <> "\""

genStringChar :: Char -> Char -> Gen Text
genStringChar delimiter ch = frequency
  [ (1, genCharEscape)
  , (10, if ch `elem` [delimiter, '\n', '\r', '\\']
           then discard
           else pure $ Text.singleton ch
    )
  ]

genRawString :: Gen PSSourceRawString
genRawString = PSSourceRawString <$> do
  chs <- listOf arbitraryUnicodeChar
  let
    k1 acc qs cs = do
      let (cs', q) = span (/= '"') cs
      k2 (acc <> cs') qs q
    k2 acc qs [] = acc <> qs
    k2 acc qs cs = do
      let (q, cs') = span (== '"') cs
      k1 (acc <> take 2 q) (qs <> drop 2 q) cs'
    chs' = k1 [] [] chs
  when (all (== '"') chs') discard
  pure $ "\"\"\"" <> Text.pack chs' <> "\"\"\""

genCharEscape :: Gen Text
genCharEscape = oneof
  [ pure "\\t"
  , pure "\\r"
  , pure "\\n"
  , pure "\\\""
  , pure "\\'"
  , pure "\\\\"
  , do
      chs <- resize 4 $ listOf1 hexDigit
      pure $ "\\x" <> Text.pack chs
  ]

numChar :: Gen Char
numChar = elements "0123456789_"

nonZeroChar :: Gen Char
nonZeroChar = elements "123456789"

hexDigit :: Gen Char
hexDigit = elements $ ['a'..'f'] <> ['A'..'F'] <> ['0'..'9']

npmForeignImportSpec :: Spec
npmForeignImportSpec = describe "npm foreign imports" $ do
  let npmLine = "foreign import nanoid from \"nanoid\" :: Int -> Effect String"
      moduleWith decls = Text.unlines $
        [ "module Example where"
        , ""
        , "import Effect (Effect)"
        , ""
        ] <> decls

  it "converts a specifier and the declaration span into the AST" $ do
    decls <- parseAstDecls (moduleWith [npmLine, "foreign import plain :: Int"])
    case decls of
      [_, AST.ExternDeclaration (ss, _) name _ specifier, AST.ExternDeclaration _ plain _ plainSpecifier] -> do
        name `shouldBe` N.Ident "nanoid"
        specifier `shouldBe` Just "nanoid"
        AST.spanName ss `shouldBe` "Example.purs"
        AST.spanStart ss `shouldBe` AST.SourcePos 5 1
        AST.spanEnd ss `shouldBe` AST.SourcePos 5 (Text.length npmLine + 1)
        plain `shouldBe` N.Ident "plain"
        plainSpecifier `shouldBe` Nothing
      _ -> expectationFailure $ "Unexpected declarations: " <> show decls

  it "keeps the specifier token and its range in the CST" $ do
    decls <- parseCstDecls (moduleWith [npmLine])
    case decls of
      [CSTT.DeclForeign _ _ _ (CSTT.ForeignNpmValue (CSTT.Labeled npm _ _))] -> do
        CSTT.nameValue (CSTT.npmName npm) `shouldBe` CSTT.Ident "nanoid"
        tokValue (CSTT.npmFrom npm) `shouldBe` TokLowerName [] "from"
        CSTT.npmSpecifier npm `shouldBe` mkString "nanoid"
        CSTT.tokRange (tokAnn (CSTT.npmSpecifierTok npm))
          `shouldBe` CSTT.SourceRange (CSTT.SourcePos 5 28) (CSTT.SourcePos 5 36)
      _ -> expectationFailure $ "Unexpected declarations: " <> show decls

  it "decodes escapes and accepts scoped subpath specifiers" $ do
    decls <- parseAstDecls $ moduleWith
      [ "foreign import a from \"@scope/pkg/sub\" :: Int"
      , "foreign import b from \"\\x6e\\x61noid\" :: Int"
      , "foreign import c from \"\"\"raw\\pkg\"\"\" :: Int"
      ]
    [ s | AST.ExternDeclaration _ _ _ s <- decls ]
      `shouldBe` [Just "@scope/pkg/sub", Just "nanoid", Just "raw\\pkg"]

  it "round-trips through the CST printer" $ do
    let src = moduleWith
          [ "foreign import nanoid {- a -} from -- b"
          , "  \"nanoid\" :: Int -> Effect String"
          ]
    case CSTP.parse src of
      (_, Right m) -> CST.printModule m `shouldBe` src
      (_, Left errs) -> expectationFailure $ show errs

  it "keeps from usable as an ordinary identifier and label" $ do
    decls <- parseAstDecls $ moduleWith
      [ "foreign import from :: Int"
      , "foreign import to from \"pkg\" :: Int"
      , "foreign import from' from \"pkg\" :: Int"
      , "f :: { from :: Int } -> Int"
      , "f { from } = from"
      , "g from = { from: from, x: from }.from"
      ]
    [ (N.runIdent i, s) | AST.ExternDeclaration _ i _ s <- decls ]
      `shouldBe` [("from", Nothing), ("to", Just "pkg"), ("from'", Just "pkg")]
    -- `foreign import from from "pkg"` uses from as both name and keyword.
    decls' <- parseAstDecls $ moduleWith ["foreign import from from \"pkg\" :: Int"]
    [ (N.runIdent i, s) | AST.ExternDeclaration _ i _ s <- decls' ]
      `shouldBe` [("from", Just "pkg")]
    imported <- parseAstDecls "module Example (from) where\nimport Data.Generic.Rep (from, to)\n"
    length imported `shouldBe` 1

  it "rejects an empty specifier" $
    parseErrors (moduleWith ["foreign import a from \"\" :: Int"])
      `shouldBe` [(CST.ErrNpmImportSpecifier, CSTT.SourcePos 5 23)]

  it "rejects a specifier that is not valid Unicode" $
    parseErrors (moduleWith ["foreign import a from \"\\xd800\" :: Int"])
      `shouldBe` [(CST.ErrNpmImportSpecifier, CSTT.SourcePos 5 23)]

  it "rejects constraints" $
    map fst (parseErrors (moduleWith ["foreign import a from \"pkg\" :: forall a. Show a => a"]))
      `shouldBe` [CST.ErrConstraintInForeignImportSyntax]

  it "requires a string literal specifier" $ do
    map fst (parseErrors (moduleWith ["foreign import a from pkg :: Int"]))
      `shouldBe` [CST.ErrToken]
    map fst (parseErrors (moduleWith ["foreign import a from \"pkg\" Int"]))
      `shouldBe` [CST.ErrToken]

parseCstModule :: Text -> IO (CSTT.Module ())
parseCstModule src = case CSTP.parse src of
  (_, Right m) -> pure m
  (_, Left errs) -> fail $ show errs

parseCstDecls :: Text -> IO [CSTT.Declaration ()]
parseCstDecls = fmap CSTT.modDecls . parseCstModule

parseAstDecls :: Text -> IO [AST.Declaration]
parseAstDecls src = case CSTP.parseFromFile "Example.purs" src of
  (_, Right (AST.Module _ _ _ decls _)) -> pure decls
  (_, Left errs) -> fail $ show errs

parseErrors :: Text -> [(CST.ParserErrorType, CSTT.SourcePos)]
parseErrors src = case CSTP.parse src of
  (_, Left errs) -> [ (CST.errType e, CSTT.srcStart (CST.errRange e)) | e <- NE.toList errs ]
  (_, Right _) -> []

npmImportSpec :: Spec
npmImportSpec = describe "npm imports" $ do
  let importLine = "import npm \"marked\" as Marked"
      moduleWith imports = Text.unlines $
        [ "module Example where"
        , ""
        ] <> imports <> ["", "x = 1"]

  it "converts to an NpmImportDeclaration in source order" $ do
    decls <- parseAstDecls $ moduleWith
      [ "import Effect (Effect)"
      , importLine
      , "import Data.Maybe"
      , "import npm \"@scope/pkg/sub\" as Scoped.Pkg"
      ]
    case decls of
      [ AST.ImportDeclaration _ effect _ _
        , AST.NpmImportDeclaration (ss, _) packageName alias
        , AST.ImportDeclaration _ maybe' _ _
        , AST.NpmImportDeclaration _ spec' alias'
        , AST.ValueDeclaration _
        ] -> do
          effect `shouldBe` N.ModuleName "Effect"
          maybe' `shouldBe` N.ModuleName "Data.Maybe"
          (packageName, alias) `shouldBe` ("marked", N.ModuleName "Marked")
          (spec', alias') `shouldBe` ("@scope/pkg/sub", N.ModuleName "Scoped.Pkg")
          AST.spanStart ss `shouldBe` AST.SourcePos 4 1
          AST.spanEnd ss `shouldBe` AST.SourcePos 4 (Text.length importLine + 1)
      _ -> expectationFailure $ "Unexpected declarations: " <> show decls

  it "keeps its tokens in the CST and round-trips through the printer" $ do
    let src = moduleWith ["import npm {- a -} \"marked\" -- b", "  as Marked"]
    m <- parseCstModule src
    CST.printModule m `shouldBe` src
    case CSTT.modImports m of
      [CSTT.ModuleImportNpm decl] -> do
        tokValue (CSTT.npmImpNpm decl) `shouldBe` TokLowerName [] "npm"
        CSTT.npmImpSpecifier decl `shouldBe` mkString "marked"
        CSTT.nameValue (CSTT.npmImpAlias decl) `shouldBe` N.ModuleName "Marked"
      imports -> expectationFailure $ "Unexpected imports: " <> show imports

  it "keeps npm usable as an ordinary identifier and label" $ do
    decls <- parseAstDecls $ Text.unlines
      [ "module Example (npm) where"
      , "import Foo (npm)"
      , "npm :: { npm :: Int } -> Int"
      , "npm { npm } = { npm: npm }.npm"
      ]
    length decls `shouldBe` 3

  it "rejects an invalid specifier and a missing alias" $ do
    parseErrors (moduleWith ["import npm \"\" as M"])
      `shouldBe` [(CST.ErrNpmImportSpecifier, CSTT.SourcePos 3 12)]
    map fst (parseErrors (moduleWith ["import npm \"marked\""]))
      `shouldBe` [CST.ErrToken]
    map fst (parseErrors (moduleWith ["import npm marked as Marked"]))
      `shouldBe` [CST.ErrToken]
    map fst (parseErrors (moduleWith ["import npm \"marked\" as marked"]))
      `shouldBe` [CST.ErrToken]

  it "rejects an npm import after declarations" $
    map fst (parseErrors "module Example where\nx = 1\nimport npm \"marked\" as Marked\n")
      `shouldBe` [CST.ErrImportInDecl]

npmCallSpec :: Spec
npmCallSpec = describe "npm calls" $ do
  let valueModule e = "module Example where\n\nx = " <> e <> "\n"
      shapeOf e = do
        decls <- parseCstDecls (valueModule e)
        case decls of
          [CSTT.DeclValue _ (CSTT.ValueBindingFields _ [] (CSTT.Unconditional _ (CSTT.Where body Nothing)))] ->
            pure (exprShape body)
          _ -> fail $ "Unexpected declarations: " <> show decls
      astOf e = do
        decls <- parseAstDecls (valueModule e)
        case decls of
          [AST.ValueDeclaration vd] | [AST.GuardedExpr [] body] <- AST.valdeclExpression vd -> pure body
          _ -> fail $ "Unexpected declarations: " <> show decls
      unpos = \case
        AST.PositionedValue _ _ e -> unpos e
        e -> e

  it "parses zero and several arguments as NpmCall with its span" $ do
    let call = "Marked.parse(input, { async: false })"
    body <- astOf call
    case unpos body of
      AST.NpmCall ss alias member [a1, a2] -> do
        alias `shouldBe` N.ModuleName "Marked"
        member `shouldBe` N.Ident "parse"
        AST.spanStart ss `shouldBe` AST.SourcePos 3 5
        AST.spanEnd ss `shouldBe` AST.SourcePos 3 (5 + Text.length call)
        case (a1, unpos a2) of
          (AST.PositionedValue argSpan _ (AST.Var _ (N.Qualified _ (N.Ident "input"))), AST.Literal _ (AST.ObjectLiteral [(key, _)])) -> do
            AST.spanStart argSpan `shouldBe` AST.SourcePos 3 18
            key `shouldBe` mkString "async"
          args -> expectationFailure $ "Unexpected arguments: " <> show args
      other -> expectationFailure $ "Unexpected expression: " <> show other
    emptyCall <- astOf "Marked.Lib.parse()"
    case unpos emptyCall of
      AST.NpmCall _ alias member [] -> (alias, member) `shouldBe` (N.ModuleName "Marked.Lib", N.Ident "parse")
      other -> expectationFailure $ "Unexpected expression: " <> show other

  it "keeps a single argument as an application of a parenthesized expression" $ do
    body <- astOf "Marked.parse(input)"
    case unpos body of
      AST.App fn (AST.PositionedValue _ _ (AST.Parens _))
        | AST.Var _ (N.Qualified (N.ByModuleName alias) member) <- unpos fn ->
            (alias, member) `shouldBe` (N.ModuleName "Marked", N.Ident "parse")
      other -> expectationFailure $ "Unexpected expression: " <> show other

  it "associates calls and applications" $ do
    let cases =
          [ ("M.f()", "M.f<>")
          , ("M.f(a, (b), c)", "M.f<a,[b],c>")
          , ("M.f (a, b)", "M.f<a,b>")
          , ("g M.f(a, b) c", "((g M.f<a,b>) c)")
          , ("M.f(x)", "(M.f [x])")
          , ("g M.f(x)", "((g M.f) [x])")
          , ("g M.f (x)", "((g M.f) [x])")
          ]
    forM_ cases $ \(src, expected) -> shapeOf src >>= (`shouldBe` expected)

  it "leaves existing application, record and accessor syntax unchanged" $ do
    let cases =
          [ ("f (a) (b) c", "(((f [a]) [b]) c)")
          , ("f (a)(b)(c)", "(((f [a]) [b]) [c])")
          , ("f (g (a)) (b)", "((f [(g [a])]) [b])")
          , ("(f) (a)", "([f] [a])")
          , ("f x { y: 1 }", "((f x) {..})")
          , ("f (a) { y: 1 }", "((f [a]) {..})")
          , ("f (r) { y = 1 }", "(f [r]{=})")
          , ("f (a) (r) { y = 1 }", "((f [a]) [r]{=})")
          , ("f (r).y", "(f [r].y)")
          , ("f (r).y (b)", "((f [r].y) [b])")
          , ("f x.y (b)", "((f x.y) [b])")
          , ("f @Int (a)", "(f@ [a])")
          ]
    forM_ cases $ \(src, expected) -> shapeOf src >>= (`shouldBe` expected)

  it "rejects unqualified calls and tuples" $ do
    parseErrors (valueModule "f()") `shouldBe` [(CST.ErrUnsupportedCall, CSTT.SourcePos 3 6)]
    parseErrors (valueModule "f(a, b)") `shouldBe` [(CST.ErrUnsupportedCall, CSTT.SourcePos 3 6)]
    parseErrors (valueModule "M.f(a)(b, c)") `shouldBe` [(CST.ErrUnsupportedCall, CSTT.SourcePos 3 11)]
    parseErrors (valueModule "(a, b)") `shouldBe` [(CST.ErrToken, CSTT.SourcePos 3 7)]
    map fst (parseErrors (valueModule "M.f(a,)")) `shouldBe` [CST.ErrToken]

  it "round-trips through the CST printer" $ do
    let src = valueModule "M.f( {- a -} a , -- b\n  M.g() ) (c)"
    m <- parseCstModule src
    CST.printModule m `shouldBe` src

npmMethodCallSpec :: Spec
npmMethodCallSpec = describe "method calls on local variables" $ do
  let valueModule e = "module Example where\n\nx = " <> e <> "\n"
      shapeOf e = do
        decls <- parseCstDecls (valueModule e)
        case decls of
          [CSTT.DeclValue _ (CSTT.ValueBindingFields _ [] (CSTT.Unconditional _ (CSTT.Where body Nothing)))] ->
            pure (exprShape body)
          _ -> fail $ "Unexpected declarations: " <> show decls
      astOf e = do
        decls <- parseAstDecls (valueModule e)
        case decls of
          [AST.ValueDeclaration vd] | [AST.GuardedExpr [] body] <- AST.valdeclExpression vd -> pure body
          _ -> fail $ "Unexpected declarations: " <> show decls
      unpos = \case
        AST.PositionedValue _ _ e -> unpos e
        e -> e

  it "parses zero and several arguments as NpmMethodCall with its span" $ do
    let call = "handle.method(input, { strict: true })"
    body <- astOf call
    case unpos body of
      AST.NpmMethodCall ss receiver method [a1, a2] -> do
        receiver `shouldBe` N.Ident "handle"
        method `shouldBe` N.Ident "method"
        AST.spanStart ss `shouldBe` AST.SourcePos 3 5
        AST.spanEnd ss `shouldBe` AST.SourcePos 3 (5 + Text.length call)
        case (a1, unpos a2) of
          (AST.PositionedValue argSpan _ (AST.Var _ (N.Qualified _ (N.Ident "input"))), AST.Literal _ (AST.ObjectLiteral [(key, _)])) -> do
            AST.spanStart argSpan `shouldBe` AST.SourcePos 3 19
            key `shouldBe` mkString "strict"
          args -> expectationFailure $ "Unexpected arguments: " <> show args
      other -> expectationFailure $ "Unexpected expression: " <> show other
    emptyCall <- astOf "schema.parse ()"
    case unpos emptyCall of
      AST.NpmMethodCall _ receiver method [] -> (receiver, method) `shouldBe` (N.Ident "schema", N.Ident "parse")
      other -> expectationFailure $ "Unexpected expression: " <> show other
    keywordMethod <- astOf "promise.then(a, b)"
    case unpos keywordMethod of
      AST.NpmMethodCall _ receiver method [_, _] -> (receiver, method) `shouldBe` (N.Ident "promise", N.Ident "then")
      other -> expectationFailure $ "Unexpected expression: " <> show other

  it "keeps a single argument as an application of a record accessor" $ do
    body <- astOf "schema.parse(input)"
    case unpos body of
      AST.App fn (AST.PositionedValue _ _ (AST.Parens arg))
        | AST.Accessor field receiver <- unpos fn
        , AST.Var _ (N.Qualified _ name) <- unpos receiver
        , AST.Var _ (N.Qualified _ argName) <- unpos arg -> do
            (field, name, argName) `shouldBe` (mkString "parse", N.Ident "schema", N.Ident "input")
      other -> expectationFailure $ "Unexpected expression: " <> show other

  it "associates method calls, record accessors and applications" $ do
    let cases =
          [ ("schema.parse()", "schema.parse<>")
          , ("schema.parse(a, (b))", "schema.parse<a,[b]>")
          , ("g schema.parse(a, b) c", "((g schema.parse<a,b>) c)")
          , ("schema.parse(x)", "(schema.parse [x])")
          , ("g schema.parse (x)", "((g schema.parse) [x])")
          , ("Zod.object({ name: Zod.string() })", "(Zod.object [{..}])")
          , ("r.a.b (x)", "(r.a.b [x])")
          , ("f r.x", "(f r.x)")
          ]
    forM_ cases $ \(src, expected) -> shapeOf src >>= (`shouldBe` expected)

  it "rejects other callees" $ do
    let cases =
          [ ("r.a.b()", 10)
          , ("M.r.parse(a, b)", 14)
          , ("(r).parse()", 14)
          , ("r.\"parse\"()", 14)
          , ("_.parse()", 12)
          , ("r.parse(a)(b, c)", 15)
          ]
    forM_ cases $ \(src, col) ->
      parseErrors (valueModule src) `shouldBe` [(CST.ErrUnsupportedCall, CSTT.SourcePos 3 col)]

  it "parses method calls in do blocks" $ do
    decls <- parseAstDecls $ Text.unlines
      [ "module Example where"
      , ""
      , "import npm \"zod\" as Zod"
      , ""
      , "validate input = do"
      , "  schema <- Zod.object({ name: Zod.string() })"
      , "  _ <- schema.safeParse(input, {})"
      , "  schema.parse(input)"
      ]
    let (_, collect, _, _, _) = AST.everythingOnValues (<>) (const []) callName (const []) (const []) (const [])
        calls = [ c | AST.ValueDeclaration vd <- decls, AST.GuardedExpr _ e <- AST.valdeclExpression vd, c <- collect e ]
        callName = \case
          AST.NpmCall _ alias member _ -> [N.runModuleName alias <> "." <> N.runIdent member]
          AST.NpmMethodCall _ receiver method _ -> [N.runIdent receiver <> "." <> N.runIdent method]
          _ -> []
    calls `shouldBe` ["Zod.string", "schema.safeParse"]

  it "round-trips through the CST printer" $ do
    let src = valueModule "handle.method( {- a -} a , -- b\n  r.f() ) (c)"
    m <- parseCstModule src
    CST.printModule m `shouldBe` src

-- | A compact rendering of how an expression was grouped: applications in
-- parentheses, parenthesized expressions in brackets and calls in angle
-- brackets.
exprShape :: CSTT.Expr () -> String
exprShape = \case
  CSTT.ExprIdent _ (CSTT.QualifiedName _ mn name) ->
    foldMap (\m -> Text.unpack (N.runModuleName m) <> ".") mn <> Text.unpack (CSTT.getIdent name)
  CSTT.ExprApp _ a b -> "(" <> exprShape a <> " " <> exprShape b <> ")"
  CSTT.ExprVisibleTypeApp _ a _ _ -> exprShape a <> "@"
  CSTT.ExprParens _ (CSTT.Wrapped _ a _) -> "[" <> exprShape a <> "]"
  CSTT.ExprCall _ a (CSTT.Wrapped _ args _) ->
    exprShape a <> "<" <> intercalate "," (foldMap (map exprShape . toList) args) <> ">"
  CSTT.ExprRecord _ _ -> "{..}"
  CSTT.ExprRecordUpdate _ a _ -> exprShape a <> "{=}"
  CSTT.ExprRecordAccessor _ (CSTT.RecordAccessor a _ path) ->
    exprShape a <> foldMap (\l -> "." <> Text.unpack (CST.printToken (tokValue (CSTT.lblTok l)))) (toList path)
  _ -> "?"
