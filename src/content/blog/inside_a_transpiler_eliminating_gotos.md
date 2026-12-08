---
author: "Sarthak Makhija"
title: "Inside a Transpiler (Part 3): Handling the Unhandleable: Eliminating GOTOs"
description: "Why one Java shape could not fit every GOTO, and how 14 ordered SEMA passes transform GOTOs into loops, continues, breaks, and state machines."
pubDate: "2026-11-24"
weight: 1
tags: ["Compiler", "Transpiler", "AST", "Control Flow", "Java", "Legacy Modernization"]
draft: false
comingSoon: false
caption: "Inside a Transpiler (Part 3): Handling the Unhandleable: Eliminating GOTOs"
---

In [Part 2: Multi-Pass AST Rewriting: SEMA and Fact Promotion](/en/blog/inside_a_transpiler_multi_pass_ast_rewriting_sema_and_fact_promotion/), we covered how our transpiler connects legacy UniBasic and modern Java across two separate AST rewriting stages: **Semantic Analysis (SEMA)** on the Source AST, and **Fact Promotion** on the Target AST.

Once you separate Source AST cleanup from Target AST fixes, most language differences (like swapping constant names, adjusting 1-based arrays to 0-based arrays, or hoisting variable declarations) are straightforward to handle.

Then you run into **`GOTO`**.

Java does not allow jumping with `goto`. Worse, UniBasic labels behave nothing like Java methods:

* **Labels are line markers, not separate methods:** In Java, one method never spills into the method below it. In UniBasic, a label only marks a line in the file. If label `STEP.1` does not end with `RETURN` or `STOP`, execution keeps falling downward and runs `STEP.2` right below it.
* **Labels can sit inside `IF` blocks and loops:** Developers can put a label in the middle of an `IF`, `BEGIN CASE`, `FOR`, or `LOOP` body and jump straight to that line from outside. Java does not allow jumping into the middle of an `if` branch or a `for` loop.
* **Closing an `IF` or `CASE` block does not return:** If code jumps to a label inside an `IF` block and reaches its `END`, execution keeps running the statements after the `END` until it finally hits a `RETURN` or `STOP`.

Removing every `GOTO` safely without changing what the program does at runtime was the hardest problem in the entire transpiler.

<div class="not-prose my-6 rounded-xl border border-zinc-200 bg-zinc-50/70 px-4 py-3 text-xs font-sans text-zinc-600 leading-relaxed">
  <strong class="text-zinc-900">Previously in Inside a Transpiler (Part 3 of 7):</strong> In <a href="/en/blog/inside_a_transpiler_architecture/" class="underline text-zinc-800 hover:text-black">Part 1: Architecture</a>, we introduced the 7-stage pipeline, and in <a href="/en/blog/inside_a_transpiler_multi_pass_ast_rewriting_sema_and_fact_promotion/" class="underline text-zinc-800 hover:text-black">Part 2: SEMA &amp; Fact Promotion</a>, we saw how multi-pass immutable AST rewriting isolates UniBasic cleanup from Java constraints. This installment tackles the hardest Source AST rewrite problem inside SEMA: removing every <code class="font-mono text-zinc-800">GOTO</code> cleanly (<a href="/en/blog/inside_a_transpiler_introduction/#the-series-roadmap" class="underline text-zinc-800 hover:text-black">Series Roadmap</a>).
</div>

---

## Real `GOTO` Patterns Found in the Codebase

Before writing any rewrite passes, we looked at how `GOTO` was actually used across the UniBasic files.

We used **Claude** to scan and group every `GOTO` and label across the repository. Out of more than 130,000 labels, raw `GOTO` statements appeared roughly 3,300 times. More importantly, those `GOTO`s do not all mean the same thing.

Instead, we found more than 10 distinct patterns of `GOTO` usage across the codebase. Below are four common ones:

### Pattern 1: Retry (`GOTO` Jumping Back to Its Own Label)
This is a **hand-written retry loop** without a `WHILE` or `LOOP` keyword. `READ ... ELSE` tries to fetch record `ORDER.ID` from `ORDERS.FILE`; when the lookup fails, execution enters the `ELSE` block, increments `ORDER.ID`, and jumps back to `READ.ORDER` to try again:

```basic
READ.ORDER:
   READ ORDER.REC FROM ORDERS.FILE, ORDER.ID ELSE
      ORDER.ID = ORDER.ID + 1
      GOTO READ.ORDER
   END
RETURN
```

### Pattern 2: Skipping to the Next Loop Iteration (Label Before `NEXT` or `REPEAT`)
Even though UniBasic has a `CONTINUE` statement, legacy programs frequently used `GOTO` for the same job: developers placed a numbered label like `30` directly on the closing `NEXT` (or `REPEAT`) line and jumped to it to skip the rest of the current iteration. Here, `PAYMENTS<PAYMENT>` reads an entry from a delimited list, and **when it is empty, `GOTO 30` skips the addition and moves straight to the next `PAYMENT`**:

```basic
FOR PAYMENT = 1 TO 12
   IF PAYMENTS<PAYMENT> = "" THEN GOTO 30
   ORDER.TOTAL = ORDER.TOTAL + PAYMENTS<PAYMENT>
30 NEXT PAYMENT
```

### Pattern 3: Skipping Ahead Inside a Loop
Unlike Pattern 2, `GOTO SKIP.TAX` stays inside the current loop iteration instead of jumping straight to `NEXT`. When an order ID is missing, it skips the tax calculation line so `TAX.TOTAL` is not updated, yet it still runs the status assignment at `SKIP.TAX:` before the loop advances:

```basic
FOR ORDER.IDX = 1 TO ORDER.COUNT
   IF ORDER.IDS<ORDER.IDX> = "" THEN GOTO SKIP.TAX
   TAX.TOTAL = TAX.TOTAL + ORDER.AMOUNTS<ORDER.IDX> * TAX.RATE
SKIP.TAX:
   ORDER.STATUS<ORDER.IDX> = "PROCESSED"
NEXT ORDER.IDX
```

### Pattern 4: Mutual `GOTO` Cycles
Here, there is no `FOR` or `LOOP` keyword at all. `READNEXT` pulls the next record ID from an active query cursor and runs `RETURN` when the cursor is empty. `READ.NEXT.BATCH` and `COUNT.BATCH` bounce back and forth via `GOTO` to **build a loop purely out of labels**:

```basic
READ.NEXT.BATCH:
   READNEXT BATCH.ID ELSE RETURN
   GOTO COUNT.BATCH
COUNT.BATCH:
   BATCH.COUNT = BATCH.COUNT + 1
   GOTO READ.NEXT.BATCH
```

---

## The Crucial Realization: One Target Shape Does Not Fit All

After studying these patterns with Claude, we hit a key realization:

> **We could not emit one single Java shape for all `GOTO` patterns.**

When removing `GOTO`s, it is tempting to pick one rule and apply it everywhere. You can either wrap the whole class in one big `while (true) switch (state)` loop, or turn every label into a private Java method and convert every `GOTO` into a method call followed by `return;` (`this.targetMethod(); return;`).

Both single-shape approaches fail quickly in real code:

<div class="my-8 grid grid-cols-1 md:grid-cols-2 gap-4 font-sans">
  <div class="p-5 rounded-xl border border-rose-200/80 bg-rose-50/40 shadow-xs">
    <div class="flex items-center gap-2 mb-2">
      <span class="text-xs font-mono font-bold uppercase tracking-wider text-rose-700 bg-rose-100 px-2 py-0.5 rounded">Approach A</span>
      <span class="font-bold text-sm text-zinc-900">One Big State Machine</span>
    </div>
    <p class="text-[13.5px] text-zinc-700 leading-relaxed m-0">
      A single <code>while (true) switch (state)</code> loop <strong>fails for Pattern&nbsp;2 (<code>GOTO 30</code> inside a <code>FOR</code> loop) and Pattern&nbsp;3 (<code>GOTO SKIP.TAX</code>)</strong> unless you tear apart every <code>FOR</code> and <code>LOOP</code> in the program into manual state transitions. Even for simple retries, it buries plain logic under state variables and dispatch code.
    </p>
  </div>
  <div class="p-5 rounded-xl border border-rose-200/80 bg-rose-50/40 shadow-xs">
    <div class="flex items-center gap-2 mb-2">
      <span class="text-xs font-mono font-bold uppercase tracking-wider text-rose-700 bg-rose-100 px-2 py-0.5 rounded">Approach B</span>
      <span class="font-bold text-sm text-zinc-900">Everything Becomes a Method Call</span>
    </div>
    <p class="text-[13.5px] text-zinc-700 leading-relaxed m-0">
      Turning every <code>GOTO</code> into a method call <strong>causes a <code>StackOverflowError</code> on Pattern&nbsp;1 (long retry loops) and Pattern&nbsp;4 (mutual <code>GOTO</code> cycles)</strong>. It also <strong>cannot handle jumps inside a <code>FOR</code> loop</strong>, such as Pattern&nbsp;2 (<code>GOTO 30</code>), Pattern&nbsp;3 (<code>GOTO SKIP.TAX</code>), or jumping straight into a loop from outside, because Java does not let a method call land in the middle of a <code>for</code> loop.
    </p>
  </div>
</div>

So we chose a different path. We defined **distinct Java shapes**, matched to each `GOTO` pattern:
* A label jumping to itself becomes a `while (true)` loop with `continue;`.
* A `GOTO` to the end of a loop becomes a Java `continue;`.
* A forward skip inside a loop becomes a Java labelled block (`blockName: { ... break blockName; }`).
* When a loop calls a helper label that uses `GOTO` to jump back into that outer loop, Java does not let the helper method run `continue;` on the enclosing loop. Instead, the helper throws a lightweight `UnibasicLoopLeave` signal (with no stack trace), and the outer loop catches it and runs `continue;` (`try { helper(); } catch (UnibasicLoopLeave e) { continue; }`).
* A one-way `GOTO` to another label becomes a private method call followed by `return;`.
* Labels that jump back and forth in cycles (and *only* those cycles) become **small, isolated state machines** (a scoped `while (true)` loop driven by a state variable that calls each label in the cycle until it finishes).

---

## Target Java Shapes: Three Examples Side by Side

To see why matching the Java shape to the pattern matters, look at three `GOTO` examples in UniBasic and the Java shapes they become.

### Example 1: `GOTO` Calling Its Own Label (Retry Loop)

Here is a subroutine that retries reading an order record when a key lookup misses:

```basic
SUBROUTINE RETRY.ORDER.READ(F.ORDERS, ORDER.ID, ORDER.REC)
GOSUB READ.ORDER
RETURN

READ.ORDER:
   READ ORDER.REC FROM F.ORDERS, ORDER.ID ELSE
      ORDER.ID = ORDER.ID + 1
      GOTO READ.ORDER
   END
RETURN
```

If this called `this.readOrder();` on every retry, a long retry sequence would keep adding stack frames. Instead, seeing that `GOTO READ.ORDER` jumps back to its own label turns the method body into a `while (true)` loop:

```java
// Generated Java Output (class wrapper, fields, newInstance(), and entry method omitted)
private void readOrder() {
    while (true) {
        this.readResult = UnibasicFileRuntime.readRecord(this.fOrders, this.orderId);
        if (this.readResult == null) {
            // ... reset orderRec ...
            this.orderId.set(this.orderId.add(UnibasicValue.from(1)));
            continue; // Rewritten from: GOTO READ.ORDER
        } else {
            this.orderRec.set(this.readResult);
        }
        return;
    }
}
```

Each failed read increments `orderId` and runs `continue;` without growing the call stack. Once the read succeeds, the loop hits `return;` and exits.

### Example 2: `GOTO` to a Label Before `NEXT` (Loop `continue`)

Now compare that with a common pattern inside loops: jumping to a label placed right on the closing `NEXT` line (or right before `REPEAT`):

```basic
SUBROUTINE SUM.PAYMENTS(PAYMENTS, ORDER.TOTAL)
ORDER.TOTAL = 0
FOR PAYMENT = 1 TO 12
   IF PAYMENTS<PAYMENT> = "" THEN GOTO 30
   ORDER.TOTAL = ORDER.TOTAL + PAYMENTS<PAYMENT>
30 NEXT PAYMENT
RETURN
```

Here, creating a new loop or extracting a method for label `30` would be useless. Label `30` just means "skip to the next payment":

```java
// Generated Java Output (class wrapper, newInstance(), method signature, and setup omitted)
for (payment = UnibasicValue.from(1);
     payment.lessThanOrEqual(UnibasicValue.from(12)).isTruthy();
     payment = payment.add(UnibasicValue.from(1))) {
    if (UnibasicArrayRuntime.get(payments, payment).equalTo(UnibasicValue.from("")).isTruthy()) {
        continue; // Rewritten from: GOTO 30 (label removed completely)
    }
    orderTotal.set(orderTotal.add(UnibasicArrayRuntime.get(payments, payment)));
}
```

Label `30` disappears completely, and `GOTO 30` turns into a normal Java `continue;` inside the `for` loop. There are no extra methods, no state flags, and the loop reads like hand-written Java.

### Example 3: Forward `GOTO` Inside a Loop (Java Labelled Block)

Compare Example 2 with a forward jump that skips only *part* of a loop body (like Pattern 3 above):

```basic
FOR ORDER.IDX = 1 TO ORDER.COUNT
   IF ORDER.IDS<ORDER.IDX> = "" THEN GOTO SKIP.TAX
   TAX.TOTAL = TAX.TOTAL + ORDER.AMOUNTS<ORDER.IDX> * TAX.RATE
SKIP.TAX:
   ORDER.STATUS<ORDER.IDX> = "PROCESSED"
NEXT ORDER.IDX
```

Here, `continue;` would skip setting `ORDER.STATUS` too. Instead, wrapping the skipped section in a **Java labelled block** lets `GOTO SKIP.TAX` turn into a clean `break skipTax;`:

```java
// Generated Java Output (class wrapper, method signature, and setup omitted)
for (orderIdx = UnibasicValue.from(1); /* ... */; orderIdx = orderIdx.add(UnibasicValue.from(1))) {
    skipTax: {
        if (UnibasicArrayRuntime.get(orderIds, orderIdx).equalTo(UnibasicValue.from("")).isTruthy()) {
            break skipTax; // Rewritten from: GOTO SKIP.TAX
        }
        taxTotal.set(taxTotal.add(UnibasicArrayRuntime.get(orderAmounts, orderIdx).multiply(taxRate)));
    }
    orderStatus.set(UnibasicArrayRuntime.set(orderStatus, orderIdx, UnibasicValue.from("PROCESSED")));
}
```

When `orderIds` is empty at `orderIdx`, `break skipTax;` jumps directly to the closing brace of `skipTax: { ... }`, skipping only the tax calculation while still marking the order as `"PROCESSED"`.

---

## The 14 Ordered Passes of `GotoAnalyser`

Turning raw UniBasic jumps into these clean Java shapes cannot be done safely in a single pass. Just like the rest of SEMA and Fact Promotion, **`GotoAnalyser`** breaks the job into **14 small, ordered Source AST passes**, running from the narrowest local jumps up to whole-program label graphs:

<div class="my-8 p-6 bg-zinc-50 border border-zinc-200/80 rounded-2xl shadow-xs font-sans">
  <div class="text-sm font-mono font-bold text-zinc-900 mb-4"><strong>GotoAnalyser: 4 Progressive Phases (14 Ordered Passes)</strong></div>
  <div class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3 text-xs">
    <div class="p-3.5 bg-white rounded-xl border border-blue-200/80">
      <div class="font-mono font-bold text-blue-700 mb-1">Phase 1: Escapes & Retries</div>
      <div class="text-zinc-600 leading-relaxed">Handle special escapes, turn self-retries into loops, and catch jumps escaping back to a calling loop.</div>
    </div>
    <div class="p-3.5 bg-white rounded-xl border border-indigo-200/80">
      <div class="font-mono font-bold text-indigo-700 mb-1">Phase 2: Loop Rewriting</div>
      <div class="text-zinc-600 leading-relaxed">Turn loop-end jumps into <code>continue</code>, forward skips into labelled blocks, and jumps <em>into</em> loops into extracted entry labels.</div>
    </div>
    <div class="p-3.5 bg-white rounded-xl border border-purple-200/80">
      <div class="font-mono font-bold text-purple-700 mb-1">Phase 3: Nested Lifting</div>
      <div class="text-zinc-600 leading-relaxed">Remove unused labels inside blocks, move labels out of <code>IF</code>/<code>CASE</code> blocks to the top level, and split trailing code so jumps into a block still run it.</div>
    </div>
    <div class="p-3.5 bg-white rounded-xl border border-emerald-200/80">
      <div class="font-mono font-bold text-emerald-700 mb-1">Phase 4: Calls, Cycles & Cleanup</div>
      <div class="text-zinc-600 leading-relaxed">Add fall-through jumps, turn one-way <code>GOTO</code>s into calls, turn cycles into small state machines, and drop dead code.</div>
    </div>
  </div>
</div>

Instead of going through all 14 passes one by one, here are five key passes that show how the pipeline works:

1. **Retries (`SelfGotoLoopRewriter`):** Turns a label that jumps back to itself into a `while (true)` loop using `CONTINUE` for retries and `EXIT` if control can reach the end.
2. **Loop `continue` (`GotoToNextIterationRewriter`):** Turns a `GOTO` inside a loop targeting a label right before `NEXT` or `REPEAT` (or at the top of a bare loop) into `CONTINUE` (using labelled `continue` across nested loops).
3. **Forward loop skips (`ForwardGotoInLoopRewriter`):** Wraps statements between a forward `GOTO` and its target label inside a loop into a named block (`Statement.NamedBlock`), replacing the `GOTO` with a labelled exit (`break blockName;`).
4. **Flattening block labels (`NestedLabelLifter`):** Moves labels written inside `IF`, `ELSE`, or `CASE` blocks up to the top level of the program. A follow-on splitter (`AfterNestedLabelSplitter`) extracts any trailing statements after the block so both normal execution and mid-block jumps still run them.
5. **Mutual `GOTO` cycles (`StateMachineRewriter`):** Builds a label graph (`GotoGraph`) to turn mutual `GOTO` cycles into **small state machines** (a `while (true)` loop driven by a state variable). This runs right after `GotoCallRewriter` has already converted one-way, non-cyclic `GOTO`s into method calls followed by `return;`.

The order matters at every step. Once Phase 2 (**Loop Rewriting**) finishes, **no jumped-to label sits inside a loop**. Once Phase 3 (**Nested Lifting**) finishes, **every label is a top-level label**, leaving Phase 4 (**Calls, Cycles & Cleanup**) to convert the remaining top-level `GOTO`s into plain method calls or small, isolated state machines. Each pass stays simple because earlier passes have already simplified the tree.

---

## Spotlight: Inside `SelfGotoLoopRewriter`

To see how one of these passes actually works, let us build **`SelfGotoLoopRewriter`** piece by piece. Its goal is to find any label that jumps back to itself (like `READ.ORDER` jumping to `READ.ORDER`), rewrite those self-jumps into `CONTINUE`, and wrap the body in a `while (true)` loop (`Statement.Loop.Bare`).

Keep in mind that **`SelfGotoLoopRewriter` is nearly the simplest pass in `GotoAnalyser`**, yet building it up step by step shows how small AST visitors fit together cleanly.

### 1. Finding Self-Jumps (`SelfGotoFinder`)

First, we need to know whether a label actually contains a `GOTO` targeting itself. `SelfGotoFinder` walks every statement inside a label's body and flips `found = true` if any `Statement.Goto` points back to `this.label`:

```java
private static final class SelfGotoFinder implements RecursiveStatementVisitor {

    private final Label label;
    private boolean found = false;

    static boolean finds(Label label, List<Statement> body) {
        SelfGotoFinder finder = new SelfGotoFinder(label);
        finder.visitAll(body);
        return finder.found;
    }

    @Override
    public void visit(Statement.Goto statement) {
        if (statement.label().equals(this.label)) {
            this.found = true;
        }
    }
}
```

### 2. Turning Matching `GOTO`s Into `CONTINUE` (`SelfGotoToContinue`)

Once we know a label jumps back to itself, **`SelfGotoToContinue`** walks the body and replaces every matching `GOTO` with `Statement.Continue`.

It also tracks `innerLoopDepth` so nested loops do not break: if a self-jump sits directly inside the label (`innerLoopDepth == 0`), a plain `continue;` restarts the retry loop. If the self-jump sits *inside* an inner `FOR` or `LOOP`, a plain `continue;` would only restart that inner loop, so it emits a **named continue** (`continue readOrder;`) and records `namedAContinue = true` so the outer retry loop knows to add that label:

```java
private static final class SelfGotoToContinue implements RecursiveStatementRewriteVisitor {

    private final Label label;
    private int innerLoopDepth = 0;
    private boolean namedAContinue = false;

    @Override
    public Statement visit(Statement.Goto statement) {
        if (!statement.label().equals(this.label)) {
            return statement;
        }
        if (this.innerLoopDepth == 0) {
            return new Statement.Continue(Optional.empty());
        }
        this.namedAContinue = true;
        return new Statement.Continue(Optional.of(this.label));
    }

    @Override
    public Statement visit(Statement.Loop.Bare statement) {
        this.innerLoopDepth++;
        Statement rewritten = RecursiveStatementRewriteVisitor.super.visit(statement);
        this.innerLoopDepth--;
        return rewritten;
    }
    // Loop.While, Loop.Until, and For track innerLoopDepth the same way
}
```

### 3. Tracking External Jumps (`JumpedToLabelCollector`)

Before wrapping a label in a new loop, we also need to know which labels across the program are jumped to from *outside* their own body. Why? Phase 3 (**Nested Lifting**) lifts nested block labels out to the top level, and it never looks inside loops. If a retry label wraps a nested label that external code jumps to, putting a loop around it would hide that nested label.

**`JumpedToLabelCollector`** runs upfront across the whole program, keeping a stack of `enclosingLabels` and recording every `Statement.Goto` whose target is *not* one of its enclosing labels:

```java
private static final class JumpedToLabelCollector implements RecursiveStatementVisitor {

    private final Set<Label> labels = new HashSet<>();
    private final Deque<Label> enclosingLabels = new ArrayDeque<>();

    static Set<Label> collect(List<Statement> statements) {
        JumpedToLabelCollector collector = new JumpedToLabelCollector();
        collector.visitAll(statements);
        return Set.copyOf(collector.labels);
    }

    @Override
    public void visit(Statement.Goto statement) {
        if (!this.enclosingLabels.contains(statement.label())) {
            this.labels.add(statement.label());
        }
    }

    @Override
    public void visit(Statement.LabelBody.AlphanumericLabelBody labelBody) {
        this.enclosingLabels.push(labelBody.label());
        this.visitAll(labelBody.body());
        this.enclosingLabels.pop();
    }
    // NumberedLabelBody and other jump statements handled the same way
}
```

### 4. Putting It Together in `SelfGotoLoopRewriter`

Now look at how `SelfGotoLoopRewriter` wires these pieces together. First it collects `jumpedToLabels`, rewrites any nested labels inside a body bottom-up (`this.rewriteBody(...)`), checks whether the label should be wrapped, runs `SelfGotoToContinue`, adds `EXIT` (`break;`) only if control can reach the end (`ReachesEnd.of(loopBody)`), and returns the new `Statement.Loop.Bare`.

Notice that `retryLoop(...)` below is **simplified**: in the full code, two extra safety guards sit alongside `!SelfGotoFinder.finds(label, body)` (`!this.canBeWrappedInALoop(body)` so a new loop does not catch an outer loop's `EXIT` or `CONTINUE`, and `this.holdsAJumpedToNestedLabel(body)` using `JumpedToLabelCollector`):

```java
public final class SelfGotoLoopRewriter implements RecursiveStatementRewriteVisitor {

    private Set<Label> jumpedToLabels = Set.of();

    public UnibasicProgram visit(UnibasicProgram program) {
        this.jumpedToLabels = JumpedToLabelCollector.collect(program.statements());
        List<Statement> rewritten = program.statements().stream()
                .map(statement -> statement.accept(this))
                .toList();
        return UnibasicProgram.copyFrom(program, rewritten);
    }

    @Override
    public Statement visit(Statement.LabelBody.AlphanumericLabelBody labelBody) {
        List<Statement> body = this.retryLoop(labelBody.label(), this.rewriteBody(labelBody.body()));
        return labelBody.withBody(body);
    }
    // NumberedLabelBody handled identically

    private List<Statement> retryLoop(Label label, List<Statement> body) {
        // Simplified: other conditions (canBeWrappedInALoop, holdsAJumpedToNestedLabel) removed
        if (!SelfGotoFinder.finds(label, body)) {
            return body;
        }
        SelfGotoToContinue selfGotoToContinue = new SelfGotoToContinue(label);
        List<Statement> loopBody = new ArrayList<>(selfGotoToContinue.rewriteBody(body));
        if (ReachesEnd.of(loopBody)) {
            loopBody.add(Statement.Exit.INSTANCE);
        }
        Optional<Label> name = selfGotoToContinue.namedAContinue() ? Optional.of(label) : Optional.empty();
        return List.of(new Statement.Loop.Bare(name, List.copyOf(loopBody)));
    }
}
```

Why check `ReachesEnd.of(loopBody)` before adding `Statement.Exit.INSTANCE`? Because if the label already ends with `RETURN`, appending `break;` at the bottom of the loop produces a Java `unreachable statement` build error. Checking reachability keeps normal fall-through exits working without breaking methods that always `return`.

And remember, **`SelfGotoLoopRewriter` is one of the simplest passes in `GotoAnalyser`**. Later passes, such as handling jumps straight into the middle of a `FOR` loop (`GotoIntoLoopRewriter`) or catching jumps that escape back into an enclosing loop (`GotoToCallingLoopRewriter`), do much heavier work on top of these same AST visitor building blocks.

---

## The Pipeline Guarantee: No `GOTO` Ever Reaches the Transformer

The biggest rule enforced by `GotoAnalyser` sits right at the boundary between **Stage 4 (SEMA)** and **Stage 5 (The Transformer)**:

> **Every `Statement.Goto` node is removed inside SEMA. Zero `GOTO` nodes ever enter the Transformer.**

Because `GotoAnalyser` runs inside `SemanticAnalyser`, all 14 passes work strictly on the **Source AST** (`source.ast`). By the time SEMA finishes, every jump has already become a structured Source AST construct:
* `Statement.Loop.Bare` with `Statement.Continue` and `Statement.Exit`
* `Statement.NamedBlock` with `Statement.LeaveNamedBlock`
* `Statement.GotoStateAndReturn` and `Statement.CallLabelAndExitIfDone` for cycles

You can see this directly in Stage 5's `StatementsTransformerRegistry`:

```java
// Stage 5: StatementsTransformerRegistry maps every Source AST node allowed past SEMA
map.put(Statement.Loop.Bare.class,              new LoopTransformer(rules, statementsTransformer));
map.put(Statement.Continue.class,               new ContinueTransformer(rules));
map.put(Statement.Exit.class,                   new ExitTransformer());
map.put(Statement.NamedBlock.class,             new NamedBlockTransformer(rules, statementsTransformer));
map.put(Statement.LeaveNamedBlock.class,        new LeaveNamedBlockTransformer(rules));
map.put(Statement.GotoStateAndReturn.class,     new GotoStateAndReturnTransformer(rules));
map.put(Statement.CallLabelAndExitIfDone.class, new CallLabelAndExitIfDoneTransformer(rules));
// Note: Statement.Goto is NOT registered here!
```

There is **no `GotoTransformer`** anywhere in the Transformer stage.

If a bug in SEMA ever left a `Statement.Goto` behind, `StatementsTransformer` throws immediately:

```java
throw new UnsupportedOperationException("No transformer for: " + statement.getClass().getSimpleName());
```

That strict boundary keeps the Transformer, Fact Promotion, and the Emitter clean: none of those stages ever have to think about `GOTO`s at all.

---

## Summary

At first, migrating thousands of legacy files full of `GOTO`s to Java looks impossible. Breaking the problem down made it straightforward:

* **Study Real Patterns First:** Scanning the codebase with Claude showed roughly 3,300 raw `GOTO`s across over 130,000 labels, clustering into clear, repeated patterns.
* **Match Each Pattern to Its Best Java Shape:** Instead of forcing every routine into a giant program-wide state machine or unsafe recursive calls, each pattern maps to clean Java (`while (true)`, `continue`, labelled `break`, method calls, or small, isolated state machines for mutual `GOTO` cycles).
* **Use Ordered Micro-Passes:** Fourteen ordered passes inside `GotoAnalyser` solve one small jump shape at a time on immutable ASTs.
* **Keep `GOTO`s Out of Stage 5:** Every `Statement.Goto` is eliminated inside SEMA, so the Transformer only ever transforms structured control flow.

With the Source AST cleanly structured, continue reading with **[Inside a Transpiler (Part 4): Foundations of an Industrial Transpiler](/en/blog/inside_a_transpiler_foundations/)** to see the core design principles (two-tier ASTs, dumb emitters, decoupled runtime verification, and engineering discipline) that kept the codebase healthy as it grew.
