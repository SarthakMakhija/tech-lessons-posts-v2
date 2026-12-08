---
author: "Sarthak Makhija"
title: "Inside a Transpiler (Part 1): Transpiler Architecture"
description: "A walkthrough of the 7-stage transpilation pipeline that converts 14,000+ files of legacy UniBasic into structured, compilable Java 17."
pubDate: 2026-11-23
weight: 1
tags: ["Compiler", "Transpiler", "Architecture", "Parser", "AST", "Java", "Legacy Modernization"]
draft: false
caption: "Inside a Transpiler (Part 1): Transpiler Architecture"
---

In the [introduction to this series](/en/blog/inside_a_transpiler_introduction/), we outlined our goal: migrating a business-critical codebase of **more than 14,000 legacy UniBasic programs** to **Java 17**.

When developers first look at legacy modernization, it is tempting to think of a transpiler as a fancy text-substitution script. You might picture reading a line of source code, matching keywords with regex or string patterns, and writing out matching Java syntax:

```basic
PRINT "CUSTOMER NAME: " : NAME
```
translates in a naive prototype to:
```java
// Naive syntax-only guess (ignores UniBasic value semantics and shared state)
System.out.println("CUSTOMER NAME: " + name);
```
Preserving actual UniBasic runtime behavior produces something very different:
```java
// Actual transpiled output
UnibasicTerminalRuntime.println(UnibasicValue.from("CUSTOMER NAME: ").concat(this.name));
```

In a real production codebase, the text-substitution idea falls apart within the first five minutes. 

UniBasic programs do not look like clean, linear scripts. They are procedural programs filled with pass-by-reference subroutine calls, untyped variables that switch freely between numbers and strings, multi-value dynamic arrays (`@AM`, `@VM`), global shared memory (`COMMON` blocks), and unstructured jumps (`GOTO`, `GOSUB`, `ON GOTO`). 

Trying to convert these constructs directly from source text to Java strings in one step gets out of hand fast. As soon as you hit a jump into the middle of a loop, or a variable modified inside an external subroutine that needs to become a class field in Java, a simple script breaks down.

To migrate thousands of legacy files reliably, :h[**a production transpiler needs a staged pipeline of isolated transformations**]. Each stage has a clear contract, works on explicit data structures, and moves the code one step closer from legacy behavior to clean, idiomatic Java.

---

## The 7-Stage Transpilation Pipeline

Our transpiler processes legacy source code through a **7-stage pipeline**. Each stage takes an immutable input from the previous stage, runs a focused set of transformations or checks, and produces a strongly typed output for the next stage.

<div class="my-8 overflow-hidden rounded-2xl border border-zinc-200/80 bg-zinc-50/50 p-2 shadow-sm">
  <img src="/transpiler_pipeline.svg" alt="The 7-Stage Transpiler Architecture Pipeline" class="w-full h-auto block select-none" />
</div>

Splitting the transpiler into explicit stages keeps each part small, easy to test, and isolated from the details of the other stages.

Let's look at the first stage in detail: **Source Discovery**.

---

## Stage 1: Source Discovery

Before the transpiler can parse a single token, it has to answer a basic question: **which files should actually be transpiled?**

In languages like C, the file system makes this obvious: `.c` files are programs to compile, and `.h` files are headers to include. UniBasic has no file extensions. When you look at a directory of UniBasic files, you cannot tell by name which file is a full program that should become a Java class, and which is simply an include file meant to be copied into other programs. If you blindly tried to transpile every file in the folder, half of them would fail because they are not programs, but partial fragments.

Source Discovery solves this by handling three tasks:

1. **Identifying Transpileable Sources (`TranspileableSources`):** Inspecting files to separate full programs from pure include files.
2. **Inlining Includes:** Recursively copying all include files into the program before parsing.
3. **Tracking Missing Includes:** Recording any missing dependencies to produce a clean diagnostic report instead of crashing.

---

### 1. Identifying Transpileable Sources

A file on disk in a UniBasic repository typically falls into one of three categories:
* **A Subroutine:** A callable program unit that starts with a `SUBROUTINE` declaration. Each one transpiles into its own Java class.
* **A Flat Executable Program:** A standalone routine with business logic and commands (`PRINT`, `CALL`, `STOP`) but no subroutine header. These run as main programs and also transpile into runnable Java classes.
* **A Pure Include Fragment:** A file containing shared `COMMON` memory blocks, record field offsets, or macro statements meant only to be copied into other routines.

```basic
* Example A: A Subroutine (Transpileable)
SUBROUTINE PROCESS.ORDER(ORDER.ID, STATUS)
    ...
RETURN

* Example B: A Flat Program (Transpileable)
PRINT "STARTING BATCH RUN"
CALL PROCESS.ORDER("ORD-101", STATUS)
STOP

* Example C: An Include Fragment (Not Transpileable)
COMMON /ORDERS/ ORDER.CACHE(100), CACHE.COUNT
EQUATE MAX.ORDERS TO 100
```

If the transpiler tried to convert every file on disk, running on Example C alone would produce a broken Java class: it has no entry point and declares shared variables outside any routine. 

Source Discovery scans the codebase to classify each file, filters out pure include fragments, and returns a strongly typed `TranspileableSources` collection.

```java
// Note: Code trimmed for brevity
public final class TranspileableSources {

    public record SourceFile(Path path, String content) { }

    private final List<SourceFile> sourceFiles;
    // Methods trimmed for brevity
}
```

Each transpileable program is wrapped in a `SourceFile` holding its path and source text. Only these verified programs move on to the next stages.

---

### 2. Inlining Includes

Once transpileable files are identified, Source Discovery builds their complete source text.

UniBasic relies heavily on textual inclusion using `$INCLUDE` or `INCLUDE` statements:

```basic
PROGRAM UPDATE.CUSTOMER
    $INCLUDE COMMON.BLOCKS
    $INCLUDE CUSTOMER.RECORD.LAYOUT
    $INCLUDE IO.ROUTINES

    CUSTOMER.RECORD<1> = "GLOBAL CORP"
    CALL WRITE.CUSTOMER(CUSTOMER.RECORD)
STOP
```

Because UniBasic has no module system or namespaces, a program cannot be parsed on its own until its include files are pulled in. Source Discovery walks the include tree recursively:

* **Arbitrary Nesting:** Resolving nested includes to any depth across the configured search paths.
* **Duplicate Inclusion Guards:** Tracking already-visited include paths to prevent infinite loops and duplicate copying.
* **Large File Expansion:** Inlining shared memory blocks and data layouts often turns a 150-line program into a **4,000+ line expanded file**.

Inlining text creates a debugging problem: when a 150-line program grows into a **4,000+ line expanded file**, tracking down a syntax error at line 3,240 is very hard with standard tools. A raw exception tells you which token failed, but gives no context about which enclosing statement was active, which branch the parser took, or which include file brought in the bad syntax.

Rather than adding complex line-mapping tables to Source Discovery, we solve this downstream with **Parser Tracing** (covered in [Part 6: Observability in Transpilers: Parser Tracing](/en/blog/inside_a_transpiler_parser_tracing/)). By treating parser rules as nested spans, the parser records its execution trace and turns a 4,000-line failure into a clear diagnostic tree that points to the exact failing rule and context in seconds.

---

### 3. Tracking Missing Includes and Diagnostic Reporting

In a large codebase modified by hundreds of developers over decades, Source Discovery will run into missing files. An include statement might point to a retired include file, a moved path, or a file that only existed on someone's machine twenty years ago.

A naive pipeline stops on the first missing file. Across 14,000 files, stopping on one error at a time forces an endless cycle of fix-and-rerun.

Source Discovery handles missing includes without halting:
1. It records the missing file reference and the including file's origin.
2. It logs all search directories that were checked.
3. It marks the dependent program as unresolvable, isolates it, and continues scanning the remaining thousands of programs.

At the end of the discovery run, the transpiler prints a diagnostic summary listing every missing include across the codebase.

---

### The Contract of Source Discovery

Source Discovery defines the input contract for the rest of the transpiler front-end:

* **Input:** File system repository paths, include directory search paths, and discovery configuration.
* **Output:** A strongly typed `TranspileableSources` collection. Each entry holds a fully inlined source string ready for the lexer, along with a list of any missing include diagnostics.

Once Source Discovery finishes, the transpiler never reads another input file from disk. The rest of the pipeline runs entirely in memory on these self-contained units.

With the source text assembled and checked, execution moves to the second stage: the **Lexer**.


---

## Stage 2: Lexer

Once Source Discovery produces the inlined source text, the next stage turns raw characters into a typed **Token Stream**.

The Lexer has a clean, one-way contract: it takes raw source text as input and produces a `TokenStream`. 

---

### 1. Decoupling the Parser from the Lexer

Typically, a parser pulls tokens from the lexer on demand (`lexer.nextToken()`), which couples the two together. In our design, :h[**the parser knows nothing about the lexer**].

The Lexer runs **eagerly**: it tokenizes the entire source file upfront into a `TokenStream`. The parser never touches character streams, character offsets, or lexer state. The `TokenStream` is just an in-memory list of all tokens:

```java
// Note: Code trimmed for brevity
public final class TokenStream {
    private final List<Token> tokens;

    public Optional<Token> tokenAt(int index) {
        if (index < 0 || index >= tokens.size()) {
            return Optional.empty();
        }
        return Optional.of(tokens.get(index));
    }

    public TokenCursor cursor() {
        return new TokenCursor(this);
    }
}
```

The parser receives the `TokenCursor`:

```java
// Note: Code trimmed for brevity
public class TokenCursor {
    private final TokenStream tokenStream;
    private int currentIndex;

    public Optional<Token> peek() {
        return this.tokenStream.tokenAt(currentIndex);
    }

    public Optional<Token> next() {
        Optional<Token> token = this.peek();
        token.ifPresent(t -> currentIndex++);
        return token;
    }
}
```

Because tokenization runs upfront in one pass, parsing works purely on an indexable list of tokens.

---

### 2. The Three Types of Lexemes

A lexeme is simply the raw substring of characters extracted from the source code. A token is the combination of that lexeme, its token type (`TokenType`), and its line number.

The UniBasic lexer handles three types of lexemes:

1. **Single-character lexemes:** Characters that always stand alone, like `(`, `)`, `,`, or `@`. The lexer emits the token right away without looking ahead.
2. **Dual-character lexemes:** Two-character operators like `+=`, `:=`, `<>`, or `<=`. Here, the lexer peeks at the next character to tell whether it is looking at a standalone operator (`+`) or a compound one (`+=`).
3. **Multi-character lexemes:** Tokens that span multiple characters:
   * **Identifiers:** Variable names like `RECORD.NAME` or `REC$TAG`, which in UniBasic can contain dots, underscores, and dollar signs.
   * **Keywords:** Statements like `SUBROUTINE`, `PRINT`, or `STOP`.
   * **Literals:** Numbers like `42` or `3.14`, and strings wrapped in single quotes (`'hello'`), double quotes (`"hello"`), or UniBasic's backslashes (`\hello\`).

---

### 3. Core Design: PeekableCharacters and LastEmission

Managing string index arithmetic by hand (`source.charAt(currentIndex + 1)`) quickly fills a lexer with noisy bounds checks and off-by-one bugs. Our Lexer delegates character movement to a small helper class: `PeekableCharacters`.

`PeekableCharacters` hides all index math, bounds checks, and lookaheads so the Lexer never works with raw offsets:

```java
// Note: Code trimmed for brevity
final class PeekableCharacters {
    private final String source;
    private int currentIndex;

    char current() { return source.charAt(currentIndex); }

    void advance() { currentIndex++; }
    
    boolean isExhausted() { return currentIndex >= source.length(); }

    boolean currentMatches(char expected) {
        return !isExhausted() && current() == expected;
    }

    String substring(int start) {
        return source.substring(start, currentIndex);
    }
}
```

With character movement tucked into `PeekableCharacters`, the main loop in `Lexer` reads like a clean dispatch table:

```java
// Note: Code trimmed for brevity
public TokenStream lex() {
    TokenStream stream = new TokenStream();
    while (!characters.isExhausted()) {
        switch (characters.current()) {
            case '(' -> {
                this.emit(stream, Token.of(TokenType.OpenParentheses, line.number()));
                advance();
            }
            case '+' -> this.emit(stream, simpleOrEqualsCompoundToken(TokenType.Plus, TokenType.PlusEquals));
            case ' ', '\t', '\n' -> advance();
            default -> {
                if (LexemeType.isIdentifierStart(characters.current()))
                    this.identifierOrKeywordToken(stream);
                // Other token rules trimmed for brevity
            }
        }
    }
    stream.add(Token.of(TokenType.EndOfSource, line.number()));
    return stream;
}
```

**Contextual Disambiguation via LastEmission**

Some characters in UniBasic cannot be resolved just by peeking at the next character. For example, is `-` binary subtraction (`PRICE - DISCOUNT`) or a negative number (`-10`)? Is `*` multiplication or a comment?

To resolve this without backtracking, the lexer tracks the previous token through `LastEmission`. By checking the last emitted token and whether it began the line, the lexer knows whether `-` follows an operator (a negative number) or an operand (subtraction).

---

### 4. Walking Through a Unit Test

To see the lexer in action, consider a unit test that verifies tokenizing an identifier containing a dot:

```java
// Note: Code trimmed for brevity
@Test
void tokenizesIdentifierToken() {
    TokenStream stream = new Lexer("RET.VAL").lex();
    Token token = stream.tokenAt(0).orElseThrow();

    assertEquals(TokenType.Identifier, token.type());
    assertEquals("RET.VAL", token.lexeme());
    assertEquals(1, token.lineNumber());
}
```

When this test executes:
1. `characters.current()` reads the initial character `'R'`.
2. `LexemeType.isIdentifierStart('R')` evaluates to `true`.
3. The lexer records the starting index and advances past `'E'`, `'T'`, `'.'`, `'V'`, `'A'`, and `'L'`.
4. It extracts the complete substring `"RET.VAL"`.
5. It checks whether `"RET.VAL"` is a reserved keyword in `Keywords`. Because it is not, it emits a `Token` of type `TokenType.Identifier` with the lexeme `"RET.VAL"` at line `1`.
6. Once all characters are read, the lexer adds a final `TokenType.EndOfSource` token to the stream.

---

### The Contract of the Lexer

The Lexer establishes the boundary between raw characters and grammatical tokens:

* **Input:** Raw source text from a `SourceFile`.
* **Output:** A `TokenStream` containing ordered `Token` instances, terminated with `EndOfSource`.

With the token stream ready, execution moves to the third stage: **Parsers**.


---

## Stage 3: Parsers

With a tokenized stream ready, execution advances to the third stage: **Parsers**.

The parser converts a flat list of tokens into a strongly typed **Source Abstract Syntax Tree (Source AST)**. It checks that statements and expressions follow UniBasic's grammar rules and builds an AST that matches the original code as written.

---

### 1. Parser Organization and the Base Parser

Rather than writing one giant parser class of tens of thousands of lines, we split the parser into small, focused subparsers. Each statement type (such as `IF`, `LOOP`, `CALL`, or `SLEEP`) has its own parser class.

All parsers inherit from a common base class: `Parser`. The base `Parser` holds the shared `TokenCursor` and provides a suite of `expect*` validation methods:

```java
// Note: Code trimmed for brevity
public abstract class Parser {
    private final TokenCursor cursor;

    protected Parser(TokenCursor cursor) {
        this.cursor = cursor;
    }

    protected Token expect(TokenType expectedType) {
        Token token = cursor.next().orElseGet(Token::endOfSource);
        if (!token.isOfType(expectedType)) {
            throw new UnexpectedTokenException(expectedType, token);
        }
        return token;
    }

    protected Token expectIdentifier() {
        return this.expect(TokenType.Identifier);
    }

    protected Token expectKeyword(String lexeme) {
        return this.expect(TokenType.Keyword, lexeme);
    }

    protected Token expectOneOf(TokenType first, TokenType second) {
        // Validates and consumes if the token matches either type
    }
}
```

These `expect*` helpers enforce the grammar directly. If an expected delimiter or keyword is missing, the parser immediately throws a structured syntax exception instead of limping along in a broken state.

---

### 2. LL(1) and Recursive Descent

Our statement parser uses two classic techniques: **LL(1)** parsing and **Recursive Descent**.

**What is LL(1)?**

The name LL(1) stands for three things:
* **First L (Left-to-right):** The parser reads the token stream sequentially from beginning to end.
* **Second L (Leftmost derivation):** The parser constructs the syntax tree from the top down, expanding the leftmost grammar rule first.
* **(1) One Token Lookahead:** By default, the parser inspects the current token (`cursor.peek()`) to decide which statement parser or grammar branch to enter.

<div class="not-prose my-6 rounded-xl border border-zinc-200 bg-zinc-50/70 p-5 font-sans space-y-3">
  <div class="text-sm font-bold text-zinc-900">Why Not LL(k)?</div>
  <p class="text-[14.5px] text-zinc-700 leading-relaxed m-0">When parsing statements, a single token lookahead is not always enough:</p>
  <ul class="list-disc pl-5 text-[14.5px] text-zinc-700 space-y-1.5 m-0">
    <li><strong>Keywords Used as Variable Names:</strong> UniBasic allows keywords to be assigned as variables (such as <code>NULL = ''</code> or <code>LOCK&lt;1&gt; = 0</code>). The parser cannot decide based on the leading keyword alone; it must check whether an assignment operator follows.</li>
    <li><strong>Dynamic Array Assignments:</strong> In <code>CUSTOMER.REC&lt;1, 2, 3&gt; = "ACTIVE"</code>, the parser must scan past arbitrarily many index dimensions to find <code>=</code> three, six, or ten tokens ahead.</li>
  </ul>
  <p class="text-[14.5px] text-zinc-700 leading-relaxed m-0">
    In streaming parsers, arbitrary lookahead requires complex sliding-window buffers. Because our lexer is <strong>eager</strong> and produces an in-memory <code>TokenStream</code> upfront, we keep parsers <strong>LL(1)</strong> by default and simply peek ahead directly through <code>TokenCursor.peekAhead(offset)</code> when needed.
  </p>
</div>

**What is Recursive Descent?**

Recursive descent is a top-down parsing technique where each grammar rule is implemented as a method or class. When grammar rules nest inside other grammar rules, parsers call each other recursively down the syntax tree.

For example, an `IF` statement contains conditional branches, each of which contains a block of statements. The `IfParser` parses the `IF` condition, then recursively invokes the general statement parser to parse each statement inside the `THEN` and `ELSE` blocks. Once the inner statements are parsed, control returns back to the `IfParser` to consume the closing `END`.

---

### 3. Pratt Parsing for Expressions

While statements cleanly follow LL(1) recursive descent, mathematical and logical expressions do not. UniBasic expressions feature over ten levels of operator precedence, prefix operators (such as unary minus `-` or `NOT`), infix operators (such as `+`, `*`, and string concatenation `:`), and comparisons (such as `<>`, `>=`, and `#`).

Parsing expressions with plain recursive descent means writing a separate method for every precedence level (`parseAddition()`, `parseMultiplication()`, `parseComparison()`, `parsePrimary()`). That creates deep call stacks, repetitive boilerplate, and rigid code.

Instead, we use **Pratt Parsing** (Top-Down Operator Precedence parsing). Rather than nesting grammar rules across dozens of methods, Pratt parsing pairs tokens with small objects called **parselets**.

> Our expression parser design is directly inspired by Bob Nystrom's classic article, [Pratt Parsers: Expression Parsing Made Easy](https://journal.stuffwithstuff.com/2011/03/19/pratt-parsers-expression-parsing-made-easy/), which adapted Vaughan Pratt's 1973 top-down operator precedence algorithm into a clean object-oriented design using parselets.

**What is a Parselet?**

A parselet is a small, single-purpose parser for one token type in an expression. Instead of hardcoding every operator rule into one big parser class, the expression parser acts as a dispatcher that hands each token to its parselet.

In Pratt parsing, parselets are categorized into two kinds based on their **syntactic position** in the token stream, rather than their mathematical operator type:

* **Prefix Parselet:** Handles any token that appears in *prefix position*, meaning it can legally open an expression. "Prefix" refers strictly to position, not operator arity. A prefix parselet is registered for:
  * Numeric and string literals (`42`, `"HELLO"`).
  * Variable identifiers (`TOTAL`, `RECORD.NAME`).
  * Unary operators (`-COUNT`, `NOT(DONE)`).
  * Grouping parentheses (`(` at the beginning of `(A + B)`).
* **Infix Parselet:** Handles any token that appears in *infix position*, meaning it sits between a completed left-hand expression and an upcoming right-hand expression. An infix parselet is registered for:
  * Binary arithmetic operators (`+`, `-`, `*`, `/`).
  * Comparisons (`=`, `#`, `<`, `>`, `<=`, `>=`).
  * String concatenation (`:` in `FIRST.NAME : " " : LAST.NAME`).
  * Function calls (`(` immediately following a function name, as in `CALCULATE(X)`).
  * Dynamic array field lookups (`<` in `RECORD<1, 2>`).

**The Dual Role of Tokens**

Because prefix and infix describe position rather than token identity, the exact same token can be registered as both a prefix parselet and an infix parselet without ambiguity:

* **The minus sign `-`:** In prefix position (`-10`), the parser invokes `UnaryParselet` to create a unary negation expression. In infix position (`A - B`), the parser invokes `BinaryOperatorParselet` to create a binary subtraction expression.
* **The open parenthesis `(`:** In prefix position (`(A + B)`), the parser invokes `GroupParselet` to evaluate a parenthesized sub-expression. In infix position (`SHOW(A, B)`), the parser invokes `OpenParenthesesParselet` to parse a function call.

The parser never needs to guess or backtrack. If it is starting an expression, it looks up the token in the prefix registry; if it already has a parsed expression on the left, it looks up the next token in the infix registry.

**The Parselet Contracts**

Pratt parsing is built around two small interfaces:

```java
// Note: Code trimmed for brevity
public interface PrefixParselet {
    Expression parse(Token token, ExpressionParser expressionParser);
}
```

```java
// Note: Code trimmed for brevity
public interface InfixParselet {
    Expression parse(Expression left, Token operator, ExpressionParser expressionParser);
    Precedence precedence();
}
```

Every `InfixParselet` defines a `precedence()` value. This is its **binding power**: how tightly the operator binds to its neighboring expressions. Multiplication (`Multiplicative`, level 6) binds tighter than addition (`Additive`, level 5).

**Implementing an Infix Operator: BinaryOperatorParselet**

Standard binary operators (such as `+`, `-`, `*`, and `/`) share a single reusable implementation:

```java
// Note: Code trimmed for brevity
public class BinaryOperatorParselet implements InfixParselet {
    private final Precedence precedence;

    public BinaryOperatorParselet(Precedence precedence) {
        this.precedence = precedence;
    }

    @Override
    public Expression parse(Expression left, Token operator, ExpressionParser expressionParser) {
        Expression right = expressionParser.parse(precedence);
        return new Expression.Binary(left, BinaryOperator.from(operator.type()), right);
    }

    @Override
    public Precedence precedence() {
        return precedence;
    }
}
```

Notice `expressionParser.parse(precedence)`. The parselet calls the parser recursively for the right-hand side and passes **its own precedence** as the floor. That one parameter gives us left-associativity automatically: the right-hand side only pulls in operators that bind strictly tighter than the current operator.

**The Pratt Engine Loop**

The entire expression parser is driven by one short loop inside `ExpressionParser`:

```java
// Note: Code trimmed for brevity
public Expression parse(Precedence minimumPrecedence) {
    Token token = advance();
    PrefixParselet prefixParselet = parseletRegistry.lookupPrefix(token.type())
            .orElseThrow(() -> new UnsupportedPrefixParseletException(token));

    Expression left = prefixParselet.parse(token, this);

    while (minimumPrecedence.isLessThan(precedenceOfNext())) {
        Token operator = advance();
        left = parseletRegistry.lookupInfix(operator.type())
                .orElseThrow()
                .parse(left, operator, this);
    }
    return left;
}
```

This loop works in three steps:
1. **Consume the prefix token:** The parser consumes the first token and runs its `PrefixParselet` to build the initial `left` expression (for example, a literal number or variable).
2. **Inspect the next operator's precedence:** The loop checks whether the next token has an infix parselet whose precedence is strictly greater than `minimumPrecedence`.
3. **Absorb and wrap:** If the next operator binds tighter, the parser consumes the operator token and calls its `InfixParselet`. That parselet consumes the right-hand side, wraps `left` and `right` into a new composite expression (such as a `Binary` node), and returns it as the new `left`.

The loop repeats until the next token's precedence is lower than or equal to `minimumPrecedence`, or until an expression delimiter is reached.

**Tracing Pratt Parsing: How `1 + 2 * 3` is Evaluated**

To see how precedence works in practice, trace how `1 + 2 * 3` is parsed:

<img src="/pratt_parsing_trace.svg" alt="Recursive Pratt Parsing Trace for 1 + 2 * 3" class="w-full my-6 rounded-lg border border-zinc-200" />

The diagram shows how binding power drives the call stack:

1. **Call 1 (`minimumPrecedence = 0`):** Consumes `1`. It peeks `+` (precedence 5). Because 5 > 0, it enters the loop, consumes `+`, and invokes `BinaryOperatorParselet(+)`, which recursively calls `parse(5)`.
2. **Call 2 (`minimumPrecedence = 5`):** Consumes `2`. It peeks `*` (precedence 6). Because 6 > 5, multiplication binds tighter than addition. It enters the loop, consumes `*`, and invokes `BinaryOperatorParselet(*)`, which recursively calls `parse(6)`.
3. **Call 3 (`minimumPrecedence = 6`):** Consumes `3`. It peeks `EndOfSource` (precedence 0). Because 0 > 6 is false, the loop immediately terminates and returns `Literal(3)`.

As the call stack unwinds, Call 2 constructs `Binary(2 * 3)` and returns it to Call 1, which constructs `Binary(1 + (2 * 3))`. If the expression had been `1 + 2 + 3`, Call 2 seeing the second `+` (precedence 5) would evaluate 5 > 5 (false), immediately returning `Literal(2)` so Call 1 can construct `(1 + 2)` first, preserving left-associativity.

---

### 4. Statement Dispatch, StatementParser, and the Parser Registry

While expression parsing relies on Pratt parsing, statement parsing is coordinated by a central dispatcher: `StatementParser`.

Each call to `StatementParser.parse()` parses one statement and returns. It keeps no loop counters or state machines; instead, it picks the statement type in three steps:

```java
// Note: Code trimmed for brevity
public class StatementParser extends Parser {
    private final StatementParserRegistry           registry;
    private final LabelDefinition                   labelDefinition;
    private final KeywordStatement                  keywordStatement;
    private final AssignmentOrFunctionCallStatement assignmentOrFunctionCallStatement;

    public StatementParser(TokenCursor cursor, ParserTrace parserTrace) {
        super(cursor);
        this.registry                          = new StatementParserRegistry(cursor, this, parserTrace);
        this.labelDefinition                   = new LabelDefinition(cursor);
        this.keywordStatement                  = new KeywordStatement();
        this.assignmentOrFunctionCallStatement = new AssignmentOrFunctionCallStatement(cursor);
    }

    public Statement parse() {
        if (this.labelDefinition.isAtLabel()) {
            return this.labelDefinition.parser().get();
        }
        if (this.keywordStatement.isAtKeywordStatement()) {
            return this.keywordStatement.parser().get();
        }
        return this.assignmentOrFunctionCallStatement.parser().get();
    }

    private final class KeywordStatement {
        private boolean isAtKeywordStatement() {
            if (this.isKeywordAssignedTo()) {
                return false;
            }
            return registry.lookup(peek().type()).isPresent();
        }

        private Supplier<Statement> parser() {
            return registry.lookup(peek().type()).orElseThrow();
        }

        private boolean isKeywordAssignedTo() {
            Token next = peekAhead(1);
            return VariableNameCandidates.contains(peek().type())
                    && (next.isAssignment() || next.isCompoundAssignment() || next.isOfType(TokenType.LessThan));
        }
    }
}
```

The dispatch logic proceeds in order of syntactic precedence:
1. **Label Definitions:** Checks if the line begins with a numeric label (`300 *`) or a named label (`HANDLE.ROW:`).
2. **Keyword Statements:** Delegates to `KeywordStatement`, which consults `registry.lookup(peek().type())`. Notice the lookahead check `isKeywordAssignedTo()`: if a registered keyword is actually being assigned to (such as `NULL = ''` or `LOCK<1> = 0`), it skips keyword statement dispatch so it can be handled as a variable assignment.
3. **Assignments and Function Calls:** Any statement without a leading statement keyword falls through to either a variable assignment (`TOTAL = 100`) or a function call (`SHOW.REPORT(ID)`).

**The Role of StatementParserRegistry**

When `StatementParser` identifies a keyword statement, it delegates construction to `StatementParserRegistry`. The registry maps token types to suppliers that build individual statement parsers:

```java
// Note: Code trimmed for brevity
final class StatementParserRegistry {
    private final Map<TokenType, Supplier<Statement>> parsers = new HashMap<>();

    StatementParserRegistry(TokenCursor cursor, StatementParser statementParser) {
        // Simple statement parsers only need the cursor
        parsers.put(TokenType.Sleep,  new SleepParser(cursor)::parse);

        // Compound statement parsers receive statementParser to parse nested blocks
        parsers.put(TokenType.For,    new ForParser(cursor, statementParser)::parse);
    }

    public Optional<Supplier<Statement>> lookup(TokenType tokenType) {
        return Optional.ofNullable(parsers.get(tokenType));
    }
}
```

This code snippet is simplified for clarity. In the production transpiler, `StatementParserRegistry` also serves as the single integration point for parser observability. Instead of registering bare suppliers, every parser is wrapped in a tracing decorator (`traced(IfParser.class, ...)`). This decorator opens and closes nested spans on a shared `ParserTrace`, recording token positions on entry and exit. When a syntax error occurs thousands of lines into an expanded file, this tracing layer builds a diagnostic tree showing every enclosing parser that was active when it failed. We cover this span-based tracing system in [Part 6: Observability in Transpilers: Parser Tracing](/en/blog/inside_a_transpiler_parser_tracing/).

**Simple Parsers versus Compound Parsers**

Notice the architectural distinction between simple parsers and compound parsers in the registry:

1. **Simple Parsers:** A leaf statement like `SleepParser` only needs the `TokenCursor` to parse its arguments:

```java
// Note: Code trimmed for brevity
public class SleepParser extends Parser {
    private final ExpressionParser expressionParser;

    public SleepParser(TokenCursor cursor) {
        super(cursor);
        this.expressionParser = new ExpressionParser(cursor);
    }

    public Statement.Sleep parse() {
        Token sleepToken = this.expect(TokenType.Sleep);
        if (this.isDurationAbsent(sleepToken)) {
            return new Statement.Sleep(new Expression.IntegerLiteral(1));
        }
        return new Statement.Sleep(this.expressionParser.parse());
    }
}
```

2. **Compound Parsers:** Statements that contain bodies (such as `ForParser`, `IfParser`, and `LoopParser`) receive `StatementParser` in their constructor:

```java
// Note: Code trimmed for brevity
public class ForParser extends Parser {
    private final StatementParser statementParser;

    public ForParser(TokenCursor cursor, StatementParser statementParser) {
        super(cursor);
        this.statementParser = statementParser;
    }

    public Statement.For parse() {
        // Header parsing logic (variable, range, step) removed for brevity
        List<Statement> body = this.parseBody();
        this.expect(TokenType.Next);
        return new Statement.For(..., body);
    }

    private List<Statement> parseBody() {
        List<Statement> body = new ArrayList<>();
        while (!this.matches(TokenType.Next)) {
            body.add(this.statementParser.parse());
            this.consumeIf(token -> token.isOfType(TokenType.Semicolon));
        }
        return body;
    }
}
```

Notice `parseBody()` in `ForParser`: it repeatedly calls `this.statementParser.parse()` until it hits the terminating `NEXT` keyword. If a statement inside the loop is an `IF` condition, an assignment, or another nested `FOR` loop, `statementParser` resolves and parses it without `ForParser` needing to know anything about other language statements.

This mutual recursion between `StatementParser` and compound statement parsers handles nesting to any depth without complex state machines.

---

### The Contract of Parsers

The Parser stage turns flat tokens into structured syntax:

* **Input:** A `TokenCursor` positioned at the beginning of the `TokenStream`.
* **Output:** A strongly typed, purely syntactic `Source AST` (`UnibasicProgram`), completely decoupled from any target-language concepts.

With the Source AST constructed, execution moves to the fourth stage: **Semantic Analysis (SEMA)**.


---

## Stage 4: Semantic Analysis (SEMA)

The parser only checks syntax: it builds an AST that reflects the UniBasic code as written. Syntax alone is not enough for translation, because UniBasic programs carry decades of legacy quirks:
* **Calls to Missing Programs:** Some called subroutines were deleted or retired years ago. In UniBasic, calling a missing subroutine only fails at runtime if execution reaches that line. In Java, referencing a missing class breaks compilation for the whole application.
* **Inline Conditional Expressions:** Assignments whose values are IF expressions (`ROW.TAG = IF c THEN a ELSE b`) have no direct assignment equivalent in Java.
* **Redundant Array Declarations:** Shared include files often define `DIM` statements to size arrays. When that include is copied into a subroutine that already receives the array as a `MAT` parameter, keeping the `DIM` would generate a fresh array allocation (`array = new UnibasicValue[n]`) and overwrite the passed-in array.
* **Global Shared Memory (`COMMON`):** Static global variables must be routed through session runtime calls.
* **Arity Mismatches:** Subroutines called with different numbers of arguments across thousands of call sites have to be reconciled.

Cleaning up, normalizing, and attaching semantic meaning to that syntax is the job of SEMA. 

Crucially, **SEMA remains 100% within the Source AST world**. It accepts a `UnibasicProgram` (Source AST) and returns an enriched `UnibasicProgram` (Source AST). It does not know or care about Java, target ASTs, or code emission.

---

### 1. The SEMA Pipeline Orchestration

Instead of running semantic analysis in one giant pass, SEMA is a pipeline of small, single-purpose **micro-rewriters**. 

In our transpiler, `SemanticAnalyser` runs **twenty-one top-level passes** in a fixed order at the time of writing this series (34 passes total when counting sub-passes). One of those steps is a sub-pipeline itself: `GotoAnalyser` runs fourteen micro-passes in sequence to untangle unstructured jumps:

```java
// Note: Code trimmed for brevity
package com.unibasictojava.transpiler.source.sema;

import java.util.List;

public final class SemanticAnalyser {

    public SemanticAnalysisResult analyse(List<UnibasicProgram> allPrograms) {
        // Step 1: Drop calls to missing legacy programs
        List<UnibasicProgram> programs = allPrograms.stream()
                .map(this::dropCallsToMissingPrograms)
                .toList();

        // Step 2: Sequential pipeline of micro-rewriters
        List<UnibasicProgram> rewritten = programs.stream()
                .map(this::insertInputTrapChecks)
                .map(this::rewriteIfExpressionsAsStatements)
                .map(this::rewriteDimAndCommonAccesses)
                // Additional passes: GOTO restructuring, COMMON block access, unused parameter detection
                .toList();

        // Step 3: Type inference, cross-program propagation, and stamping
        return new SemanticAnalysisResult(this.stampTypes(rewritten));
    }

    private UnibasicProgram dropCallsToMissingPrograms(UnibasicProgram program) {
        return new MissingProgramCallRewriter(missingProgramSet).visit(program);
    }
}
```

Instead of walking through every pass in detail, here are a few examples of the legacy problems SEMA resolves:

* **`MissingProgramCallRewriter`:** Replaces calls to retired legacy subroutines with safe placeholder statements, preventing unresolved symbol errors during Java builds.
* **`IfExpressionToStatementRewriter`:** Rewrites assignments containing inline IF expressions (`X = IF condition THEN a ELSE b`) into standard IF statements (`IF condition THEN X = a ELSE X = b`), simplifying subsequent control-flow analysis.
* **`CommonAccessRewriter`:** Identifies references to UniBasic `COMMON` blocks (global memory shared across independent programs) and rewrites them into structured session runtime accessors (`UnibasicSessionRuntime.get` and `set`).
* **`GotoAnalyser`:** A composite sub-pipeline of fourteen micro-passes dedicated solely to restructuring unstructured jumps: converting retries into clean loops, lifting nested jump labels, and synthesizing state machines for jump cycles.
* **`TypeStampingRewriter`:** Propagates inferred variable types across program boundaries until reaching a fixpoint, stamping concrete types onto AST identifiers so downstream stages can emit strongly-typed Java declarations.

Notice the design of this pipeline: each pass takes an immutable `UnibasicProgram` and returns a new `UnibasicProgram`. The output of one rewriter becomes the input to the next.

---

### 2. Core Architectural Design Patterns in SEMA

Running semantic analysis across millions of lines of code takes clean structure. SEMA is built on five core design patterns:

**1. Immutable AST**

AST nodes (`UnibasicProgram`, `Statement`, `Expression`) are modeled as immutable Java records and sealed hierarchies. A SEMA pass never mutates an AST node in place.

The root of every parsed program file is represented by `UnibasicProgram`:

```java
// Note: Code trimmed for brevity
package com.unibasictojava.transpiler.source.ast;

import java.util.List;

public record UnibasicProgram(
        String name,
        List<Statement> statements,
        boolean hasSubroutines
) {
    public static UnibasicProgram copyFrom(UnibasicProgram original, List<Statement> statements) {
        return new UnibasicProgram(original.name(), statements, original.hasSubroutines());
    }
}
```

Statements are structured as a sealed interface where each syntactic variant is an immutable record that implements double-dispatch visitor methods:

```java
// Note: Code trimmed for brevity
package com.unibasictojava.transpiler.source.ast;

import java.util.List;

public sealed interface Statement
        permits Statement.If,
                Statement.Assignment,
                Statement.Call,
                Statement.For,
                Statement.DroppedCall /* and 60+ other concrete forms */ {

    Statement accept(StatementRewriteVisitor visitor);
    void accept(StatementVisitor visitor);

    record Assignment(Expression target, Expression value) implements Statement {
        @Override
        public Statement accept(StatementRewriteVisitor visitor) {
            return visitor.visit(this);
        }
        @Override
        public void accept(StatementVisitor visitor) {
            visitor.visit(this);
        }
    }

    record If(
            Expression condition,
            List<Statement> thenBody,
            List<Statement> elseBody,
            boolean chainedElseIf
    ) implements Statement {
        @Override
        public Statement accept(StatementRewriteVisitor visitor) {
            return visitor.visit(this);
        }
        @Override
        public void accept(StatementVisitor visitor) {
            visitor.visit(this);
        }
    }
}
```

Because AST nodes are immutable, a SEMA pass never edits a node in place. When a pass changes something, it returns a new node, and `UnibasicProgram.copyFrom(original, newStatements)` creates an updated program root.

This immutable style avoids hidden side effects, makes passes thread-safe, and prevents state corruption across passes. Even with dozens of passes creating new tree nodes, the pipeline stays fast: in production, :h[**our transpiler processes over 14,000 UniBasic programs and finishes the entire pipeline in 75 to 80 seconds to write all Java files, with zero risk of cross-pass state corruption**].

**2. The External Visitor Pattern: How Visit and Accept Work Together**

Many language tools turn AST nodes into heavy objects by putting validation, type checks, and rewrite helpers directly on the node classes. That mixes data with behavior and ties the syntax tree to every analysis step.

In our codebase, AST nodes are plain data records. All analysis and rewrite logic lives outside them in visitor classes:

```java
// Note: Code trimmed for brevity
package com.unibasictojava.transpiler.source.ast;

public interface StatementRewriteVisitor {

    // Default identity pass-through implementations
    default Statement visit(Statement.Assignment statement) { return statement; }
    default Statement visit(Statement.Call statement) { return statement; }
    default Statement visit(Statement.If statement) { return statement; }
    default Statement visit(Statement.For statement) { return statement; }
    // Default implementations for remaining statements trimmed for brevity
}
```

For read-only inspection (such as gathering subroutine dependencies or scanning for undeclared variables), the architecture provides a companion `StatementVisitor` interface where each visit method returns `void`.

When walking a list of statements, each element has the abstract `Statement` type. Because Java picks method overloads at compile time, `visitor.visit(statement)` will not compile: without a sixty-branch `instanceof` chain, Java does not know which overload to call.

To avoid that, `accept` and `visit` use double dispatch in two steps:

1. **The traversal asks the node to introduce itself:** The traversal calls `statement.accept(visitor)`. Java polymorphically dispatches this call to the concrete record instance (for example, `Statement.Call`).
2. **The node introduces itself back to the visitor:** Inside `Statement.Call`, the node calls `visitor.visit(this)`:
   ```java
   @Override
   public Statement accept(StatementRewriteVisitor visitor) {
       // Inside this class, 'this' is definitely a Statement.Call
       return visitor.visit(this);
   }
   ```
   Because `this` is statically typed as `Statement.Call`, Java resolves the call directly to the overloaded `visit(Statement.Call)` method on the visitor at compile time.
3. **The visitor returns the transformed or original statement:** If the visitor overrides `visit(Statement.Call)`, its custom transformation executes and returns the new statement. If not, the default identity method in `StatementRewriteVisitor` simply passes the statement through (`return statement;`).

This pattern gives us three clear benefits:

* **Zero Type Cascades:** Neither the SEMA passes nor the AST nodes ever write `instanceof` checks or manual downcasts.
* **Declarative Rewriter Passes:** A pass only overrides the specific statement kinds it alters. All other statement types fall through to the default identity method automatically.
* **Pure AST Records:** AST records contain no transpiler business logic. They simply store syntax data and introduce themselves to visitors.

**3. Eliminating Traversal Duplication and Revealing Pass Intent via RecursiveStatementRewriteVisitor**

UniBasic contains over thirty statement types, many of which contain nested statement blocks (such as `IF` branches, `FOR` loops, `WHILE`/`UNTIL` loops, and `BEGIN CASE` clauses).

If every SEMA rewriter had to walk those nested blocks by hand, we would run into two problems:

1. **Massive Boilerplate Duplication:** Every rewriter would duplicate dozens of lines of identical tree-walking code to unpack compound statements, transform their bodies, and rebuild the nodes.
2. **Obscured Pass Intent:** Without a shared recursive visitor, you would have to read every `visit` method in a class just to see what the pass actually changes. When 90% of a file is boilerplate block traversal, the real logic gets buried.

To solve both problems, the base interface `RecursiveStatementRewriteVisitor` provides default recursive traversal logic for every compound statement:

```java
// Note: Code trimmed for brevity
package com.unibasictojava.transpiler.source.ast;

import java.util.List;

public interface RecursiveStatementRewriteVisitor extends StatementRewriteVisitor {

    default List<Statement> rewriteBody(List<Statement> body) {
        return body.stream().map(statementInBody -> statementInBody.accept(this)).toList();
    }

    @Override
    default Statement visit(Statement.If statement) {
        return new Statement.If(
                statement.condition(),
                rewriteBody(statement.thenBody()),
                rewriteBody(statement.elseBody()),
                statement.chainedElseIf()
        );
    }

    @Override
    default Statement visit(Statement.For statement) {
        return new Statement.For(
                statement.name(),
                statement.variable(),
                statement.from(),
                statement.to(),
                statement.step(),
                statement.until(),
                statement.whileCondition(),
                rewriteBody(statement.body())
        );
    }

    // Default implementations for other compound statements trimmed for brevity
}
```

By extending `RecursiveStatementRewriteVisitor`, each SEMA pass becomes easy to read at a glance:

* **Intent-Revealing Code:** A rewriter only overrides the node types it actually changes. If you open `MissingProgramCallRewriter` and see only `visit(Statement.Call)`, you know what the pass does right away, with no noise from block traversal code.
* **Guaranteed Deep Traversal:** Nested statements inside `IF` branches or `FOR` loops are automatically visited without the author having to remember to recurse manually.

**4. Micro-Rewriters: One Job per Pass**

Each rewriter has a single, well-defined responsibility:
* `MissingProgramCallRewriter`: drops calls to retired legacy subroutines.
* `IfExpressionToStatementRewriter`: rewrites IF expressions in assignments to standard IF statements.
* `MatParameterDimDropRewriter`: removes redundant array allocations for parameters.
* `TypeStampingRewriter`: annotates identifiers with inferred type metadata.

This strict separation ensures each pass is simple, isolated, and easy to verify through targeted unit tests.

**5. Strict Pass Isolation: Zero Inter-Pass Coupling**

SEMA passes **never** call one another. Pass A never imports or depends on Pass B. `SemanticAnalyser` runs them in a set order, and each pass behaves like a pure function: `UnibasicProgram -> UnibasicProgram`. That keeps passes easy to test, debug, and change without hidden side effects.

---

### 3. Deep Dive into a SEMA Pass: MissingProgramCallRewriter

To see these patterns together, look at `MissingProgramCallRewriter`.

In a decades-old codebase, programs often call subroutines that no longer exist because they were retired, replaced, or deleted. In UniBasic, calling a missing subroutine only fails at runtime if that line executes. In Java, emitting a call to a missing class breaks the build for the entire application.

`MissingProgramCallRewriter` intercepts calls to missing programs and transforms them into non-executable placeholder statements that retain the original subroutine name and the reason it was dropped:

```java
// Note: Code trimmed for brevity
public final class MissingProgramCallRewriter implements RecursiveStatementRewriteVisitor {

    private final MissingProgramSet missingProgramSet;

    public MissingProgramCallRewriter(MissingProgramSet missingProgramSet) {
        this.missingProgramSet = missingProgramSet;
    }

    public UnibasicProgram visit(UnibasicProgram program) {
        return UnibasicProgram.copyFrom(program, this.rewriteBody(program.statements()));
    }

    @Override
    public Statement visit(Statement.Call statement) {
        return this.missingProgramSet
                .reasonFor(statement.programName())
                .<Statement>map(reason -> new Statement.DroppedCall(statement.programName(), reason))
                .orElse(statement);
    }
}
```

Notice how clean and compact this implementation is:
1. **Zero Traversal Boilerplate:** The rewriter implements `RecursiveStatementRewriteVisitor` and overrides **only** `visit(Statement.Call statement)`. Whether a `CALL` statement appears at the top level, nested inside an `IF` block, or inside a loop, the base visitor reaches it automatically.
2. **Targeted Transformation:** If `missingProgramSet` does not contain the target program name, `orElse(statement)` returns the statement unchanged. The rewriter only intervenes when a subroutine is confirmed missing.
3. **Pure AST Transformation:** If the program is missing, it returns a new `Statement.DroppedCall` record containing the program name and reason. Later, the emitter can turn this into an informative Java comment rather than failing code emission.

---

### The Contract of SEMA

The Semantic Analysis stage transforms raw syntactic trees into semantically validated, enriched representations:

* **Input:** A syntactically valid `UnibasicProgram` straight from the parser.
* **Output:** A semantically normalized and type-stamped `UnibasicProgram`.

`UnibasicProgram` is the **final Source AST** after lexing, parsing, and semantic cleanup. Once SEMA finishes, this tree is done: no later pass modifies it. It is the clean representation of the legacy program, ready to be converted to Java in **Stage 5: The Transformer**.

---

## Stage 5: The Transformer

Moving from Semantic Analysis to the Transformer is the main turning point in the pipeline: **crossing from UniBasic to Java**.

Stages 1 through 4 stay **100% inside the Source AST world**: the lexer, parsers, and SEMA rewriters only deal with UniBasic syntax and semantics. Downstream, Stages 6 (Fact Promotion) and 7 (Emitter) stay **100% inside the Target AST world**, dealing only with Java classes, variable scopes, and formatting.

The **Transformer** is the only bridge between the two. Its job is **AST Transformation**: converting a validated, type-stamped `UnibasicProgram` Source AST into a `JavaProgram` Target AST.

---

### Why We Need Transformation: Bridging the Semantic Gap

When transpiling between closely aligned languages (such as Java to Kotlin or C to C++), many constructs share similar execution models: classes map to classes, methods map to methods, and conditional branches map directly.

Moving from a legacy procedural language like UniBasic to Java is very different. UniBasic statements are tied closely to its database engine, and many core operations have **no equivalent syntax in Java**:

* **`MATREAD`:** In UniBasic, `MATREAD` is a first-class language statement that reads an entire record from a database file and automatically populates a dimensioned array. Java has no language keyword for reading database records into arrays.
* **`SLEEP`:** Pausing execution is a built-in statement in UniBasic (`SLEEP 5`), whereas Java has no `sleep` statement; pausing execution requires calling an operating system or runtime API.
* **`LOCATE`:** Searches dynamic delimited arrays and tracks the insertion index if a match is not found. Java has no built-in language construct for multi-value array searching.
* **`OCONV` and `ICONV`:** Built-in operators for date, time, and currency masking that must become method calls on formatting runtime libraries.

Because these operations have no direct Java syntax, the transpiler cannot just swap keywords. It has to **transform** them into Java Target AST constructs: classes, method calls, runtime library calls, and try-catch blocks.

---

### 1. Why Separate Source and Target ASTs?

It is tempting to build a single "hybrid" AST where source and target constructs share the same node classes.

In a hybrid AST, nodes have to carry both worlds at once. One statement node ends up mixing legacy concepts (dynamic array delimiters, shared memory blocks, matrix dimensions) with Java concepts (visibility modifiers, static flags, JVM types). Every pass gets cluttered with checks asking whether a node is still in legacy form or already partly Java. Worse, changing the legacy grammar leaks into code emission, and improving the generated Java forces changes to source AST nodes.

In our architecture, the boundary between the source language and the target language is absolute:

* **Source AST (`source.ast`):** Models legacy UniBasic grammar and semantics exclusively (`Statement.If`, `Statement.MatRead`, `Statement.GoSub`, `Expression.FieldAccess`). It contains zero references to Java, classes, visibility modifiers, or JVM types.
* **Target AST (`target.ast`):** Models the syntax and structure of modern Java 17 (`Statement.Class`, `Statement.Method`, `Statement.LocalDeclaration`, `Statement.TryCatch`). It contains zero knowledge of UniBasic keywords or runtime quirks.
* **Transformer Layer (`transformer`):** The dedicated translation bridge. Specialized transformers take analyzed Source AST nodes as input and emit clean Target AST nodes as output.

Keeping the two ASTs separate gives us three main benefits:

1. **Independent Evolution:** The Source AST models UniBasic syntax cleanly, while the Target AST models clean, idiomatic Java without legacy artifacts.
2. **A Dumb, Pure Emitter:** Because the Target AST already represents pure Java, the emitter has zero business logic or legacy knowledge. It is a straightforward string serializer that prints formatting, braces, and semicolons.
3. **Isolated Testability:** Every transformer can be verified in isolation with unit tests asserting that a specific Source AST node translates into the expected Target AST representation.

---

### 2. The Target AST: Modeling Java 17 Directly

The root of the Target AST is `JavaProgram`:

```java
// Note: Code trimmed for brevity
package com.unibasictojava.transpiler.target.ast;

public record JavaProgram(String unibasicProgramName, Statement.Class classStatement) {

    public String packageName() {
        return classStatement.packageName();
    }

    public String javaFileName() {
        return classStatement.className() + ".java";
    }
}
```

Every statement in the generated Java class is modeled through the sealed `Statement` hierarchy in `target.ast`:

```java
// Note: Code trimmed for brevity
package com.unibasictojava.transpiler.target.ast;

import java.util.List;

public sealed interface Statement
        permits Statement.Class,
                Statement.Method,
                Statement.LocalDeclaration,
                Statement.Assignment,
                Statement.Call,
                Statement.If,
                Statement.Loop,
                Statement.For,
                Statement.TryCatch,
                Statement.Return,
                Statement.Comment /* and other Java constructs */ {

    sealed interface Call extends Statement permits Call.Runtime, Call.Instance, Call.Private {
        record Runtime(Expression.RuntimeCall runtimeCall) implements Call {}
        record Instance(Expression.InstanceCall instanceCall) implements Call {}
        record Private(String methodName) implements Call {}
    }

    record Return() implements Statement {
        public static final Return INSTANCE = new Return();
    }

    record If(
            Expression condition,
            List<Statement> thenBody,
            List<Statement> elseBody,
            boolean chainedElseIf
    ) implements Statement {}
}
```

Every record in this hierarchy represents a native Java construct. UniBasic constructs like `COMMON`, `EQUATE`, `MATREAD`, and `GOSUB` are gone.

---

### 3. Inside a Transformer: Transforming UniBasic to Java

Just as `StatementParser` dispatches raw tokens to individual statement parsers in Stage 3, `StatementsTransformer` dispatches Source AST statements to dedicated statement transformers via a registry:

```java
// Note: Code trimmed for brevity
package com.unibasictojava.transpiler.transformer;

public final class StatementsTransformer {

    private final StatementsTransformerRegistry registry;

    public com.unibasictojava.transpiler.target.ast.Statement transform(
            com.unibasictojava.transpiler.source.ast.Statement statement) {
        return registry
                .lookup(statement.getClass())
                .orElseThrow(() -> new UnsupportedOperationException("No transformer for: " + statement.getClass().getSimpleName()))
                .transform(statement);
    }
}
```

To see AST transformation in its simplest form, consider `SleepTransformer`.

In UniBasic, pausing program execution is a language keyword:

```basic
SLEEP 5
```

In Java, there is no `sleep` statement or keyword. Pausing execution requires invoking an API method on an operating system runtime utility (`UnibasicOsRuntime.sleep(5)`).

`SleepTransformer` performs this exact translation across the language boundary:

```java
// Note: Code trimmed for brevity
package com.unibasictojava.transpiler.transformer.misc;

import com.unibasictojava.transpiler.source.ast.Statement.Sleep;
import com.unibasictojava.transpiler.target.ast.Statement;
import com.unibasictojava.transpiler.transformer.Transformer;
import com.unibasictojava.transpiler.transformer.runtime.RuntimeCallCandidates;
import com.unibasictojava.transpiler.transformer.runtime.RuntimeCallFactory;

public final class SleepTransformer extends Transformer {

    private final RuntimeCallFactory runtimeCallFactory;

    public SleepTransformer(List<TransformerRule> rules) {
        super(rules);
        this.runtimeCallFactory = new RuntimeCallFactory(new ExpressionTransformer());
    }

    @Override
    public Statement transform(com.unibasictojava.transpiler.source.ast.Statement statement) {
        Sleep sleepStatement = (Sleep) statement;
        return new Statement.Call.Runtime(
                runtimeCallFactory.resolve(new RuntimeCallCandidates.SleepCandidate(this.applyRules(sleepStatement.duration())))
        );
    }
}
```

Observe what happened during this transformation:
1. **Input:** `com.unibasictojava.transpiler.source.ast.Statement.Sleep` (Source AST).
2. **Translation:** The transformer applies name and expression rules, constructs a runtime call candidate, and wraps it in a Java method invocation.
3. **Output:** `com.unibasictojava.transpiler.target.ast.Statement.Call.Runtime` (Target AST).

When this Target AST node eventually reaches the emitter, the emitter prints:

```java
UnibasicOsRuntime.sleep(5);
```

---

### 4. Composable Expression Rewriting with `TransformerRule`

Notice in the `SleepTransformer` example above that the duration expression is passed through `this.applyRules(sleepStatement.duration())`.

UniBasic statements are composed of expressions: variable identifiers, array accesses, string concatenations, and function invocations. Across different statements (`ASSIGNMENT`, `PRINT`, `IF`, `LOOP`, `SLEEP`), expressions consistently require semantic adjustments before they can be transformed into target Java constructs:

* **Variable Name Normalization (`VariableNameTransformerRule`):** UniBasic identifiers use uppercase words separated by periods (such as `TOTAL.COUNT` or `CUST.NAME`). In Java, these must become idiomatic camelCase (`totalCount`, `custName`), or map to domain-specific names registered in an external domain registry.
* **Zero-Based Array Indexing (`ArrayAccessZeroBasedIndicesTransformerRule`):** UniBasic arrays are 1-based (the first element is `SCORES(1)`). Java arrays are 0-based (`scores[0]`). Literal integer indices must be decremented by one, while dynamic variable indices (`SCORES(I)`) must be rewritten as `(i - 1)`.

If every statement transformer handled identifier renaming, array index math, and expression adjustments on its own, that code would be duplicated across dozens of classes.

To avoid that duplication, expression-level rewrites live in composable rules behind the **`TransformerRule`** interface:

```java
// Note: Code trimmed for brevity
package com.unibasictojava.transpiler.transformer;

import com.unibasictojava.transpiler.source.ast.Expression;

@FunctionalInterface
public interface TransformerRule {

    Expression transform(Expression expression);
}
```

Because `TransformerRule` is a functional interface that accepts a Source AST `Expression` and returns a rewritten Source AST `Expression`, rules are completely composable. Multiple rules can be chained together in sequence, with each rule receiving the output of the preceding one.

#### How the Base Transformer Chains Rules

Every statement transformer inherits from the abstract base class `Transformer`:

```java
// Note: Code trimmed for brevity
package com.unibasictojava.transpiler.transformer;

import com.unibasictojava.transpiler.source.ast.Expression;
import com.unibasictojava.transpiler.source.ast.Statement;
import java.util.List;

public abstract class Transformer {

    private final List<TransformerRule> rules;

    protected Transformer(List<TransformerRule> rules) {
        this.rules = rules;
    }

    protected Transformer() {
        this.rules = List.of();
    }

    public abstract com.unibasictojava.transpiler.target.ast.Statement transform(Statement statement);

    protected Expression applyRules(Expression expression) {
        Expression result = expression;
        for (TransformerRule rule : rules) {
            result = rule.transform(result);
        }
        return result;
    }
}
```

When a transformer processes a statement, it passes each inner expression to `applyRules(expression)`. The expression flows through the registered rule chain before being converted into a Target AST node.

#### Concrete Example: Zero-Based Array Index Shifting

Consider `ArrayAccessZeroBasedIndicesTransformerRule`. In UniBasic, developers access dimensioned arrays using 1-based indexing:

```basic
SCORES(1) = 100
SCORES(CURRENT.INDEX) = 200
```

In Java, arrays start at index 0. If `1` is left as `1`, the generated Java code accesses the second element instead of the first, introducing an off-by-one bug.

`ArrayAccessZeroBasedIndicesTransformerRule` solves this by implementing `TransformerRule` along with `RecursiveExpressionVisitor`:

```java
// Note: Code trimmed for brevity
package com.unibasictojava.transpiler.transformer.rules;

import com.unibasictojava.transpiler.source.ast.BinaryOperator;
import com.unibasictojava.transpiler.source.ast.Expression;
import com.unibasictojava.transpiler.source.ast.RecursiveExpressionVisitor;
import com.unibasictojava.transpiler.transformer.TransformerRule;

public final class ArrayAccessZeroBasedIndicesTransformerRule 
        implements TransformerRule, RecursiveExpressionVisitor {

    @Override
    public Expression transform(Expression expression) {
        return expression.accept(this);
    }

    @Override
    public Expression visit(Expression.ArrayGet expression) {
        return new Expression.ArrayGet(
                expression.base(), 
                expression.indices().stream().map(this::toZeroBased).toList()
        );
    }

    @Override
    public Expression visit(Expression.ArraySet expression) {
        return new Expression.ArraySet(
                expression.base(), 
                expression.indices().stream().map(this::toZeroBased).toList()
        );
    }

    private Expression toZeroBased(Expression index) {
        Expression adjustedIndex = index.accept(this);
        if (adjustedIndex instanceof Expression.IntegerLiteral(int value)) {
            // Constant adjustment immediately: 1 becomes 0
            return new Expression.IntegerLiteral(value - 1);
        }
        // Dynamic expression: wrap in a subtraction (index becomes index - 1)
        return new Expression.Binary(adjustedIndex, BinaryOperator.Subtract, new Expression.IntegerLiteral(1));
    }
}
```

Notice how clean this separation of responsibilities is:
* **Literal Constant Optimization:** If the index is a literal integer like `SCORES(1)`, the rule decrements the value directly during AST transformation (`0`), producing clean Java: `scores[0]`.
* **Dynamic Safety:** If the index is a variable or expression like `SCORES(CURRENT.INDEX)`, the rule wraps it in a binary subtraction: `scores[currentIndex - 1]`.
* **Arbitrary Nesting:** Because it implements `RecursiveExpressionVisitor`, nested array lookups (such as `SCORES(LOOKUP(1))`) automatically have both the inner and outer indices adjusted: `scores[lookup[0] - 1]`.

#### How Statement Transformers Use Rules

Now consider how `ScalarAssignmentTransformer` leverages this rule pipeline when converting an assignment statement:

```java
// Note: Code trimmed for brevity
package com.unibasictojava.transpiler.transformer.assignment;

final class ScalarAssignmentTransformer extends Transformer {

    private final ExpressionTransformer transformer;

    ScalarAssignmentTransformer(List<TransformerRule> rules) {
        super(rules);
        this.transformer = new ExpressionTransformer();
    }

    Statement.Assignment transform(Identifier identifier, Expression value) {
        // 1. Run all rules across target and value expressions
        target.ast.Expression adaptedTarget = transformer.transform(this.applyRules(identifier));
        target.ast.Expression adaptedValue  = transformer.transform(this.applyRules(value));

        // 2. Emit target assignment statement
        return new Statement.Assignment(adaptedTarget, adaptedValue);
    }
}
```

When transpiling the UniBasic statement:

```basic
RESULT.COUNT = SCORES(1) + 10
```

1. `this.applyRules(identifier)` normalizes `RESULT.COUNT` to `resultCount`.
2. `this.applyRules(value)` passes the right-hand side through the rule pipeline:
   * `VariableNameTransformerRule` normalizes `SCORES` to `scores`.
   * `ArrayAccessZeroBasedIndicesTransformerRule` detects `SCORES(1)` and converts the index from `1` to `0`.
3. `ExpressionTransformer` transforms the adjusted expressions into `target.ast.Expression` representations.
4. The emitter prints clean, idiomatic Java:

```java
resultCount = scores[0].add(UnibasicValue.from(10));
```

Separating statement structure from expression rewriting lets each statement transformer focus on its own statement mapping while expression rules stay small, composable, and easy to test.

---

### 5. How Candidates Decouple Transformers from the Runtime Library

Notice that `SleepTransformer` does not hardcode class names or method strings like `"UnibasicOsRuntime.sleep"`.

In naive transpilers, transformers hardcode runtime method names as strings. That scatters runtime method names and signatures across dozens of classes. If the runtime team renames a method or changes a parameter type, the transpiler silently emits broken Java code.

To prevent this coupling, every construct that requires runtime assistance delegates to our **[Target Runtime Library](/en/blog/inside_a_transpiler_target_runtime/)** through a structured two-layer abstraction:

1. **Typed Call Candidates (`RuntimeCallCandidates`):** Every operation requiring runtime support is modeled as an immutable Java record (such as `RuntimeCallCandidates.SleepCandidate(duration)` or `ConvertCandidate(variable, search, replace)`). The transformer simply packages its transformed expressions into this record.
2. **Centralized Resolution (`RuntimeCallFactory`):** The transformer passes the candidate to `runtimeCallFactory.resolve(candidate)`. The factory looks up the candidate in a centralized catalog (`RuntimeCallMappings`), validates argument counts and type bindings, and constructs the strongly-typed `Statement.Call.Runtime` node.

This candidate-driven pattern keeps transformers decoupled from runtime implementation details. As covered in [Building the Target Runtime: Contract-First Development and Automated Stub Generation](/en/blog/inside_a_transpiler_target_runtime/#contract-first-development-and-automated-stub-generation), this central registry acts as a single source of truth: our build tools inspect all `RuntimeCallCandidates` records via Java reflection and generate the interface stubs and contracts for the runtime library team automatically, preventing interface drift.

---

### The Contract of the Transformer

The Transformer is the boundary between legacy UniBasic and target Java:

* **Input:** A semantically validated, type-stamped `UnibasicProgram` (Source AST).
* **Output:** A fully structured, object-oriented `JavaProgram` (Target AST).

Once a program crosses this boundary, :h[**no Source AST node ever appears in the pipeline again**]. The legacy source language has been completely transformed into Java representations. The remaining stages operate exclusively on the Target AST to optimize declarations and emit production-ready source files.

---

## Stage 6: The Fact Promoter

Once Stage 5 finishes transforming UniBasic into Java, the resulting `JavaProgram` is structurally a Target AST, but it is not yet valid, compilable Java.

This brings us to **Stage 6: The Fact Promoter**.

Just as SEMA resolves UniBasic quirks in the Source AST, Fact Promotion handles Java scoping, field promotion, and JVM constraints in the Target AST.

---

### 1. Why We Need Fact Promotion: The Domain Mismatch

Why can't the Transformer directly emit finished Java AST nodes? Why do we need an entire analysis stage after transformation?

The reason is the **domain mismatch** between a procedural language like UniBasic and an object-oriented language like Java.

In UniBasic, programs follow a flat procedural execution model:
* A file's main `SUBROUTINE` declaration acts as the program entry point.
* Internal subroutines are simply labels within the same file, jumped to via `GOSUB LABEL`. These labels share all variables in the file freely.
* Variables have no types or explicit declarations: assigning to a variable simply causes it to spring into existence.

When the Transformer converts this procedural program into an object-oriented Java structure:
* The program becomes a Java class (`Statement.Class`).
* The top-level `SUBROUTINE` becomes the class's **`public` method** (the entry point).
* Every internal `GOSUB` jump label is transformed into a **`private` method** on that same class.

This mapping exposes Java rules that did not exist in the UniBasic code:

1. **Local Variables vs. Class Fields:** In UniBasic, internal jump labels freely access variables initialized by the main code. In Java, a private method cannot access another method's local stack frame. If a variable is read or written across both the public entry method and a private label method, it cannot remain a method-local variable: it must be **promoted to an instance field** on the class (`FieldCollector` and `FieldReferenceRewriter`).
2. **Variable Declaration Hoisting:** In UniBasic, assigning a variable inside a conditional block makes it available everywhere downstream. But in Java, local variables are lexically scoped to the block `{ ... }` in which they are declared:
   ```basic
   IF STATUS = "ACTIVE" THEN
       BALANCE = 100
   ELSE
       BALANCE = 0
   END
   PRINT BALANCE
   ```
   If a transpiler simply translates the first assignment to `var balance = 100;` inside the `if` block, Java's scoping rules break the build:
   ```java
   if (status.equals("ACTIVE")) {
       var balance = 100; // Scoped strictly to this block!
   } else {
       var balance = 0;   // Scoped strictly to this block!
   }
   System.out.println(balance); // Java build error: cannot find symbol 'balance'
   ```
   Because variables declared inside `{ ... }` blocks cease to exist when the block exits, their declarations must be **hoisted** to the enclosing method level before the block so they remain in scope for subsequent statements (`BlockAssignmentHoistRewriter` and `LocalDeclarationRewriter`).
3. **Method Name Conflicts:** When a parameterless UniBasic subroutine has the same name as an internal jump label, both transform into zero-argument methods with identical names (`public void sumWidgets()` and `private void sumWidgets()`). Java rejects this as a duplicate method declaration (`MethodNameClashRewriter`).
4. **JVM Method Bytecode Limits:** The JVM enforces a 64 KB bytecode limit per method. A large legacy program of several thousand lines easily hits this limit and has to be split across chained private methods (`LongClassSplitter`).

Notice why SEMA could never solve these issues: **SEMA works in the UniBasic world**, where classes, fields, block scoping, and JVM limits do not exist. Fact Promotion works **100% in the Target AST world** to satisfy these Java rules.

---

### 2. Architectural Symmetry: SEMA on the Target AST

`FactPromoter` follows the same structure as `SemanticAnalyser`. It runs a sequence of isolated **micro-rewriters** over the Target AST:

```java
// Note: Code trimmed for brevity
package com.unibasictojava.transpiler.fact;

public class FactPromoter {

    public JavaProgram collect(JavaProgram program) {
        Statement.Class classStatement = program.classStatement();

        // Sequential pipeline of micro-rewriters across the Target AST
        classStatement = this.methodNameClashRewriter.rewrite(classStatement);
        classStatement = this.blockAssignmentHoistRewriter.rewrite(classStatement);
        classStatement = this.localDeclarationRewriter.rewrite(classStatement);
        // Additional passes: field promotion, method splitting, import hoisting

        return new JavaProgram(program.unibasicProgramName(), classStatement);
    }
}
```

In our transpiler, `FactPromoter` runs **sixteen focused passes** over the Target AST. Instead of walking through all sixteen, here are a few examples of how Fact Promotion adapts the code to Java's scoping and structural rules:

* **`MethodNameClashRewriter`:** Detects collisions where a parameterless subroutine and an internal jump label share the same name. It renames the private helper to `routine<Name>` and updates internal call sites to prevent duplicate method declaration errors in Java.
* **`BlockAssignmentHoistRewriter`:** Identifies variables assigned inside conditional branches or loop bodies and hoists declaration hints to the enclosing method level, ensuring variables do not fall out of lexical scope downstream.
* **`FieldCollector` and `FieldReferenceRewriter`:** Scans methods across the class to identify variables accessed across both the public entry method and private label methods, promoting them into class-level instance fields (`this.fieldName`).
* **`LongClassSplitter`:** Splits very large methods spanning thousands of lines into chained private methods so every method stays well below the JVM 64 KB bytecode limit.
* **`LocalDeclarationRewriter`:** Finds the first assignment to each remaining method-local variable and transforms it into a `var` declaration (`var balance = 100;`), eliminating manual type bookkeeping during emission.

The design patterns mirror SEMA completely:
* **Pure Immutable Target AST:** AST nodes are immutable records. Rewriters create new nodes rather than mutating existing ones.
* **External Visitor Pattern:** Tree walking is externalized via `fact.StatementRewriteVisitor` and `fact.RecursiveStatementRewriteVisitor`.
* **Micro-Rewriters:** Each pass owns exactly one responsibility: `FieldCollector` only collects shared fields, `MethodNameClashRewriter` only resolves clashing method names, and `LocalDeclarationRewriter` only places `var` declarations on first assignments.

---

### 3. A Concrete Fact Promotion Pass: MethodNameClashRewriter

To see how Fact Promotion resolves target domain constraints using the Visitor pattern, consider `MethodNameClashRewriter`.

In UniBasic, a subroutine declaration becomes a public method in Java, while internal jump labels become private helper methods. When a subroutine takes zero parameters and contains an internal label with the exact same name as the program, this transformation produces a direct method name conflict:

```basic
! Inside program SUM.WIDGETS (no parameters)
GOSUB SUM.WIDGETS
...
SUM.WIDGETS:
  PRINT "SUMMING WIDGETS"
  RETURN
```

When transformed into Java, the program becomes class `SumWidgets`. The main routine becomes `public void sumWidgets()`, and the internal label becomes `private void sumWidgets()`:

```java
public class SumWidgets {
    public static SumWidgets newInstance() {
        return new SumWidgets();
    }

    public void sumWidgets() {
        this.sumWidgets(); // Ambiguous call: which sumWidgets is meant?
    }

    private void sumWidgets() { // Java build error: duplicate method sumWidgets()
        System.out.println("SUMMING WIDGETS");
    }
}
```

Because both methods have the same name and zero arguments, Java rejects this as a duplicate method declaration. Calling `this.sumWidgets()` would also be ambiguous and could cause infinite recursion.

To resolve this conflict, the transpiler must do two things:
1. Rename the private helper method declaration from `sumWidgets` to `routineSumWidgets`.
2. Locate and rewrite every private call site calling `sumWidgets()` anywhere across the entire class, even if buried inside deeply nested `if` statements, loops, or `try-catch` blocks.

How does Fact Promotion find and update these call sites without writing hundreds of lines of tree-walking boilerplate?

The answer is that :h[**Fact Promotion rewriters use the exact same External Visitor Pattern as SEMA**].

`MethodNameClashRewriter` delegates this traversal to a dedicated Target AST visitor, `PrivateMethodRenamer`:

```java
// Note: Code trimmed for brevity
package com.unibasictojava.transpiler.fact;

import com.unibasictojava.transpiler.target.ast.Statement;
import com.unibasictojava.transpiler.transformer.JavaNamingConvention;

import java.util.List;
import java.util.Optional;

public class MethodNameClashRewriter {

    public Statement.Class rewrite(Statement.Class classStatement) {
        Optional<Statement.Method> clashingMethod = classStatement.privateMethodNamedLikeThePublicMethod();
        if (clashingMethod.isEmpty()) {
            return classStatement;
        }

        String clashingName = clashingMethod.get().methodName();
        String newName = JavaNamingConvention.prefixedMethodName(clashingName); // such as routineSumWidgets
        
        PrivateMethodRenamer renamer = new PrivateMethodRenamer(clashingName, newName);
        List<Statement.Method> methods = classStatement.methods().stream()
                .map(renamer::rewrite)
                .toList();

        return classStatement.withMethods(methods);
    }

    /**
     * Target AST visitor that renames private method calls across nested statement trees.
     * Note: This is fact.RecursiveStatementRewriteVisitor operating on the Java Target AST,
     * distinct from source.ast.RecursiveStatementRewriteVisitor used during SEMA.
     */
    static final class PrivateMethodRenamer implements RecursiveStatementRewriteVisitor {

        private final String oldName;
        private final String newName;

        PrivateMethodRenamer(String oldName, String newName) {
            this.oldName = oldName;
            this.newName = newName;
        }

        Statement.Method rewrite(Statement.Method method) {
            boolean isClashing = method.visibility() == Statement.Method.Visibility.PRIVATE 
                    && method.methodName().equals(oldName);
            String name = isClashing ? newName : method.methodName();
            return new Statement.Method(name, method.parameters(), this.rewriteBody(method.body()), method.visibility());
        }

        @Override
        public Statement visit(Statement.Call.Private statement) {
            return statement.methodName().equals(oldName) 
                    ? new Statement.Call.Private(newName) 
                    : statement;
        }
    }
}
```

Notice how `PrivateMethodRenamer` operates as a pure Target AST visitor:

* **Target AST vs. Source AST Visitors:** Note that this is `com.unibasictojava.transpiler.fact.RecursiveStatementRewriteVisitor`, the Java AST counterpart of `source.ast.RecursiveStatementRewriteVisitor`. While the source visitor traverses UniBasic statements (`MATREAD`, `EQUATE`, `GOSUB`), this target visitor traverses Java statements (`Statement.If`, `Statement.Loop`, `Statement.TryCatch`, `Statement.Call.Private`).
* **Zero Traversal Boilerplate:** `PrivateMethodRenamer` does not need to write visitor methods for `Statement.If`, `Statement.Loop`, `Statement.For`, or `Statement.TryCatch`. The base `RecursiveStatementRewriteVisitor` handles recursive traversal through compound statement bodies automatically.
* **Targeted Dispatch:** The visitor overrides only the exact AST node it cares about: `visit(Statement.Call.Private)`. When it encounters a private call targeting `oldName`, it returns a new `Statement.Call.Private(newName)`. All other statement types pass through untouched.
* **Declaration Renaming:** When visiting method declarations, it checks whether the method is `PRIVATE` and matches `oldName`, renaming the declaration to `routineSumWidgets`. The public `sumWidgets()` method retains its original name and signature, ensuring external call sites remain completely unaffected.

This symmetry shows that whether we are analyzing UniBasic or adapting Java, :h[**the transpiler uses the exact same visitor pattern on both sides**].

---

### The Contract of Fact Promotion

Fact Promotion makes sure the Target AST follows Java's scoping and structural rules:

* **Input:** A raw `JavaProgram` produced by the Transformer, where variables and methods still reflect procedural UniBasic scoping.
* **Output:** A semantically sound `JavaProgram` with promoted class fields, properly scoped local declarations, resolved method name clashes, and hoisted imports.

Once Fact Promotion finishes, :h[**the Target AST is guaranteed to represent syntactically and semantically valid Java**]. The final stage, the Emitter, does not need to compute scopes, detect fields, or worry about name collisions. Its only job is to print the code.


---

## Stage 7: The Emitter

Once Fact Promotion finishes, the AST has reached its final form. It is a valid, semantically sound `JavaProgram` Target AST. Every variable declaration has been placed, every class field has been promoted, and every method name clash has been resolved.

This brings us to the final stage of the pipeline: **Stage 7: The Emitter**.

The responsibility of the Emitter is straightforward: convert the in-memory Target AST into cleanly formatted Java source files on disk.

---

### 1. The "Dumb" Serializer: Why Emitters Should Never Be Smart

In naive transpilers, code emission is often built as one big string-concatenation loop. A single visitor walks the AST, checks statement types, looks up type info, and appends text to a `StringBuilder`:

```java
// Note: Code trimmed for brevity
// Antipattern: The "Smart" Emitter
if (node instanceof LegacyCall call) {
    if (call.isFunction()) {
        builder.append("var result = ");
    }
    builder.append("RuntimeHelpers.").append(call.name()).append("(");
    // string concatenation, manual indentation counting, comma tracking...
}
```

That pattern is a common trap. Mixing semantic checks with string formatting makes the code hard to maintain: small formatting tweaks can break generated logic, and tests have to check raw output strings instead of structured data.

In our architecture, :h[**the Emitter is intentionally dumb**]:

1. **Zero Legacy Knowledge:** The Emitter has no awareness of UniBasic. It does not know what `MATREAD`, `GOSUB`, or `EQUATE` mean. It only understands Java AST nodes.
2. **Zero Semantic Decisions:** The Emitter performs no type checking, no scope calculations, and no statement restructuring. All semantic problems were already resolved in SEMA (for UniBasic) and Fact Promotion (for Java).
3. **Pure String Printing:** The Emitter's sole responsibility is serialization: walking the Target AST and generating formatted, indented Java code with correct braces and semicolons.

---

### 2. The Two-Tier Architecture: Emitters and Templates

To keep serialization modular and maintainable, code emission is split into two cleanly separated tiers:

<div class="not-prose my-8 max-w-xl mx-auto space-y-2.5 font-sans">
  <div class="p-4 bg-white border border-amber-200/90 rounded-xl shadow-xs">
    <div class="flex items-center justify-between mb-1">
      <span class="font-mono text-xs font-bold text-amber-700 bg-amber-50 px-2 py-0.5 rounded border border-amber-200/70">Target AST Node</span>
      <span class="text-[11px] font-mono text-zinc-400">Input</span>
    </div>
    <div class="text-sm font-semibold text-zinc-900">Structured Java AST (<code class="font-mono text-xs bg-zinc-100 px-1.5 py-0.5 rounded">Statement.If</code>)</div>
  </div>
  <div class="flex flex-col items-center">
    <div class="w-0.5 h-3.5 bg-amber-300"></div>
    <div class="w-2 h-2 border-r-2 border-b-2 border-amber-400 rotate-45 -mt-1.5"></div>
  </div>
  <div class="p-4 bg-white border border-indigo-200/90 rounded-xl shadow-xs">
    <div class="flex items-center justify-between mb-1">
      <span class="font-mono text-xs font-bold text-indigo-700 bg-indigo-50 px-2 py-0.5 rounded border border-indigo-200/70">AST-Aware Emitter</span>
      <span class="text-[11px] font-mono text-indigo-600">builds template</span>
    </div>
    <div class="text-sm font-semibold text-zinc-900"><code class="font-mono text-xs bg-zinc-100 px-1.5 py-0.5 rounded">IfEmitter</code> dispatches AST fields</div>
  </div>
  <div class="flex flex-col items-center">
    <div class="w-0.5 h-3.5 bg-indigo-300"></div>
    <div class="w-2 h-2 border-r-2 border-b-2 border-indigo-400 rotate-45 -mt-1.5"></div>
  </div>
  <div class="p-4 bg-white border border-purple-200/90 rounded-xl shadow-xs">
    <div class="flex items-center justify-between mb-1">
      <span class="font-mono text-xs font-bold text-purple-700 bg-purple-50 px-2 py-0.5 rounded border border-purple-200/70">Syntax-Aware Template</span>
      <span class="text-[11px] font-mono text-purple-600">renders layout</span>
    </div>
    <div class="text-sm font-semibold text-zinc-900"><code class="font-mono text-xs bg-zinc-100 px-1.5 py-0.5 rounded">FixedLayoutTemplate.ifElse</code> manages braces &amp; indentation</div>
  </div>
  <div class="flex flex-col items-center">
    <div class="w-0.5 h-3.5 bg-emerald-300"></div>
    <div class="w-2 h-2 border-r-2 border-b-2 border-emerald-400 rotate-45 -mt-1.5"></div>
  </div>
  <div class="p-4 bg-emerald-50/50 border border-emerald-200/90 rounded-xl shadow-xs">
    <div class="flex items-center justify-between mb-1">
      <span class="font-mono text-xs font-bold text-emerald-700 bg-emerald-100/70 px-2 py-0.5 rounded border border-emerald-200/70">Output</span>
      <span class="text-[11px] font-mono text-emerald-600">.java</span>
    </div>
    <div class="text-sm font-semibold text-zinc-900">Formatted Java Source Text</div>
  </div>
</div>

* **Emitters are AST-Aware:** An `Emitter` understands what a `target.ast` node means. It inspects an AST record, dispatches child nodes to child emitters, and composes high-level syntax templates. However, an emitter never performs direct string formatting.
* **Templates are Syntax-Aware:** A `Template` knows how Java constructs appear on the page. It manages indentation levels, braces, parentheses, commas, and line breaks. A template has zero knowledge of the AST: it only knows how to turn itself into a `String` at a requested indentation depth.

The foundation of the AST-aware tier is the abstract `Emitter` base class:

```java
// Note: Code trimmed for brevity
package com.unibasictojava.transpiler.target.emitter;

import com.unibasictojava.transpiler.target.ast.Statement;
import com.unibasictojava.transpiler.target.emitter.template.Template;

public abstract class Emitter {

    public final Template emit(Statement statement) {
        Template template = this.emitStatement(statement);
        return this.needsStatementTerminator() ? template.addStatementTerminator() : template;
    }

    protected abstract Template emitStatement(Statement statement);

    protected abstract boolean needsStatementTerminator();
}
```

Notice the Template Method pattern in `emit()`. In Java, simple statements (such as variable assignments, method calls, and `return` statements) require a trailing semicolon `;`. Compound block statements (such as `if`, `for`, and `while` loops) end with a closing brace `}` and must not have a trailing semicolon.

Rather than scattering semicolon logic across string templates, the base `Emitter` enforces this distinction structurally. Every concrete subclass must implement `needsStatementTerminator()`. If a statement needs termination, the base class automatically wraps the template via `template.addStatementTerminator()`.

**Core Advantages of the Template Architecture**

Pairing the Template Method pattern in `Emitter` with the syntax-aware `Template` hierarchy gives us several clear benefits:

1. **Enforcing Language Invariants at the Class Level:** Java's semicolon rules are strict. By making `emit()` a Template Method, `Emitter` enforces this rule in the base class. Every subclass must implement `needsStatementTerminator()`, so a developer adding a new emitter cannot forget a semicolon.
2. **Decoupling AST Semantics from Formatting Rules:** Emitters are **AST-aware**: they inspect `target.ast` records and build templates, with no knowledge of spaces, newlines, or indentation depth. Templates are **syntax-aware**: they know how to format Java keywords, braces, parentheses, and indentation, with no knowledge of AST nodes. If formatting changes (such as indentation width or brace style), only `Template` classes change; no emitter has to be touched.
3. **Deferred Rendering and Contextual Indentation:** When using `StringBuilder`, indentation is usually tracked with mutable counters (`indent++`, `indent--`). One missed decrement inside a nested branch throws off indentation for the rest of the file. With templates, rendering is **deferred**: emitters build a template tree first, and string emission only starts when `template.render(0)` runs on the root. Each block template renders its children with `depth + 1`, so a nested block can never corrupt the indentation of surrounding statements.
4. **Isolated Unit Testability:** Emitter tests check that AST nodes produce the right `Template` tree, while template tests check exact indentation and line layouts without building any AST nodes.

Just like the Transformer and SEMA, statement emission is coordinated through a dedicated registry:

```java
// Note: Code trimmed for brevity
package com.unibasictojava.transpiler.target.emitter;

final class StatementsEmitterRegistry {

    private final Map<Class<?>, Emitter> emitters;

    StatementsEmitterRegistry(StatementsEmitter statementsEmitter) {
        Map<Class<?>, Emitter> map = new HashMap<>();
        map.put(Statement.Return.class,       new ReturnEmitter());
        map.put(Statement.If.class,           new IfEmitter(statementsEmitter));
        map.put(Statement.For.class,          new ForEmitter(statementsEmitter));
        map.put(Statement.Call.Runtime.class, new CallEmitter());
        // Additional registrations: assignments, loops, try-catch, comments, and so on

        this.emitters = Map.copyOf(map);
    }

    Optional<Emitter> lookup(Class<?> statementClass) {
        return Optional.ofNullable(emitters.get(statementClass));
    }
}
```

The top-level `StatementsEmitter` looks up the appropriate `Emitter` for each AST node in the registry and delegates emission. When an emitter encounters nested statement blocks (such as the body of an `if` statement or loop), it calls back into `StatementsEmitter.emitAll(...)`, enabling clean, recursive tree traversal.

---

### 3. A Concrete Walkthrough: IfEmitter and FixedLayoutTemplate

To see this two-tier separation in practice, consider `IfEmitter`:

```java
// Note: Code trimmed for brevity
package com.unibasictojava.transpiler.target.emitter.conditional;

public final class IfEmitter extends Emitter {

    @Override
    protected Template emitStatement(Statement statement) {
        Statement.If ifStatement = (Statement.If) statement;
        Template condition       = expressionEmitter.emit(ifStatement.condition());
        List<Template> thenBody  = statementsEmitter.emitAll(ifStatement.thenBody());

        return FixedLayoutTemplate.ifElse(condition, thenBody, this.emitElse(ifStatement));
    }

    @Override
    protected boolean needsStatementTerminator() {
        return false;
    }
}
```

Look at how concise this is:
* `IfEmitter` does not assemble strings or format braces. It extracts the condition expression, transforms it into a template via `ExpressionEmitter`, maps the body statements via `StatementsEmitter`, and passes them to `FixedLayoutTemplate.ifElse(...)`.
* If the statement represents a chained `else if`, it emits the nested `If` directly without enclosing braces, generating idiomatic `else if (...) { ... }` rather than deeply nested `else { if (...) { ... } }` blocks.
* Because an `if` block ends with `}`, `needsStatementTerminator()` returns `false`.

The corresponding `Template` interface defines the single formatting contract:

```java
// Note: Code trimmed for brevity
package com.unibasictojava.transpiler.target.emitter.template;

public interface Template {

    String render(int depth);

    default Template addStatementTerminator() {
        return depth -> this.render(depth) + ";";
    }
}
```

When `render(depth)` is called on the root template, it computes the exact indentation (such as four spaces per level) and recursively renders its nested children. Because every template manages its own layout, adding new language features or modifying code formatting never impacts AST transformation or semantic analysis.

---

### The Contract of the Emitter

The contract of the Emitter concludes the transpilation pipeline:

* **Input:** A fully validated, fact-promoted `JavaProgram` Target AST.
* **Output:** A root `Template` hierarchy representing the complete Java class.

Once the Emitter builds the root template, all AST work is finished. A renderer turns the template tree into text and a sink writes the result:

```java
// Note: Code trimmed for brevity
// 1. The Emitter constructs the hierarchical syntax Template from the Target AST
Template template = javaProgramEmitter.emit(javaProgram);

// 2. The Renderer renders the template to text and hands it to a Sink
String sourceText = template.render(0);
sink.sync(new RenderedFile(moduleName, javaProgram.packageName(), javaProgram.javaFileName(), sourceText));
```

A lightweight `Renderer` coordinates this final step with a pluggable `Sink`:
* **`Sink.Disk`:** Writes `.java` source files to disk within standard Gradle multi-module directory structures (`<outputDirectory>/<module>/src/main/java/<package path>/<file>`).
* **`Sink.InMemory`:** Captures rendered files in memory, allowing automated test suites to verify generated Java code across hundreds of programs in milliseconds without disk I/O overhead.

At the end of Stage 7, :h[**the transformation from legacy MultiValue UniBasic to idiomatic, buildable Java is complete**].

---

## The Complete Pipeline in Action: Tracing an End-to-End Example

Now that we have covered all seven stages, let's trace a single statement through the entire pipeline:

```basic
SLEEP DURATION + 5
```

Here is what happens at each stage:

| Stage | Operation | Representation / Output |
| :--- | :--- | :--- |
| **Stage 1: Source Discovery** | File intake and preprocessing | Resolves include dependencies and feeds raw UniBasic text into the pipeline. |
| **Stage 2: The Lexer** | Streaming tokenization | Produces token stream: `[KEYWORD_SLEEP, IDENTIFIER("DURATION"), PLUS, NUMBER("5")]`. |
| **Stage 3: The Parser** | Pratt expression parsing | Constructs Source AST node: `source.ast.Statement.Sleep(new Expression.Binary(new Expression.Identifier("DURATION"), BinaryOperator.Plus, new Expression.IntegerLiteral(5)))`. |
| **Stage 4: SEMA** | Semantic analysis and validation | Resolves variable bindings, checks argument counts, and validates expressions. Returns type-stamped Source AST. |
| **Stage 5: The Transformer** | AST Transformation across domains | Transforms `Statement.Sleep` into `Statement.Call.Runtime` using `RuntimeCallCandidates.SleepCandidate`, mapping to `UnibasicOsRuntime.sleep(...)`. |
| **Stage 6: The Fact Promoter** | Target domain adaptation | Detects whether `duration` is local or shared. If shared with an internal label, promotes it to an instance field; otherwise hoists declaration as `var duration`. |
| **Stage 7: The Emitter** | Text serialization | `CallEmitter` wraps expressions into `FixedLayoutTemplate.runtimeCall`, `Emitter` appends `;`, and `Sink.Disk` writes the formatted line to disk: `UnibasicOsRuntime.sleep(duration.add(UnibasicValue.from(5)));`. |

---

## Key Architectural Takeaways

Building a transpiler that can convert millions of lines of legacy business logic comes down to a few clean structural choices. The main lessons from our implementation are:

1. **Strict Stage Decoupling:** Every stage has one clear contract with fixed inputs and outputs. The Lexer does not parse. The Parser does not validate types. The Transformer does not promote class fields. The Emitter does not make semantic decisions.
2. **Immutable ASTs Over In-Place Mutation:** AST nodes are immutable records. Modifications always construct new nodes. This prevents hard-to-track state bugs, makes micro-passes easy to test, and allows safe multi-threaded runs.
3. **Dual-AST Architecture (Source vs. Target):** Never blend legacy language semantics with target language semantics in a single hybrid AST. Keeping `source.ast` and `target.ast` strictly separated isolates language quirks and keeps each AST clean, idiomatic, and strongly typed.
4. **Architectural Symmetry (SEMA vs. Fact Promotion):** Analysis passes on the Source AST (SEMA) address legacy domain quirks. Analysis passes on the Target AST (Fact Promotion) address target domain requirements. Both use identical external visitor patterns and micro-rewriters.
5. **Decoupled Runtime with Candidate Records:** Decouple code transformers from target runtime libraries using typed candidate records (`RuntimeCallCandidates`). Centralizing runtime bindings prevents interface drift and allows automated generation of runtime contracts.
6. **Two-Tier Serialization:** Keep emitters AST-aware and templates syntax-aware. Base classes enforce statement semicolons automatically, avoiding missing-semicolon bugs and messy string concatenation.

---

## What Is Next in the Series?

Now that we have walked through the full transpiler pipeline, the next article looks closely at how the tree rewrites work:

Continue reading with [Inside a Transpiler (Part 2): Multi-Pass AST Rewriting: SEMA and Fact Promotion](/en/blog/inside_a_transpiler_multi_pass_ast_rewriting_sema_and_fact_promotion/), where we explore how immutable ASTs, structural sharing, SEMA, and Fact Promotion bridge legacy procedural semantics and modern JVM constraints.
