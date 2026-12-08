---
author: "Sarthak Makhija"
title: "Inside a Transpiler (Part 7): Transpiling at Enterprise Scale"
description: "Solving 64 KB JVM bytecode limits (Code too large), ghost calls, cryptic naming, Gradle module packaging, and heap pressure across 14,000 legacy files."
pubDate: 2026-11-28
weight: 7
tags: ["Compiler", "Transpiler", "Java", "JVM", "Bytecode", "Legacy code", "Architecture", "Legacy Modernization"]
draft: false
comingSoon: false
caption: "Inside a Transpiler (Part 7): Transpiling at Enterprise Scale"
---

Toy transpiler demos make migration look simple. In a demo, you assume clean input files, a formal grammar, complete dependency graphs, and a target runtime ready for generated code.

When migrating a thirty-year-old enterprise codebase with **more than 14,000 UniBasic files**, real-world scale breaks every single one of those assumptions.

Some of these problems showed up on day one while scanning the repository; others only surfaced once transpilation succeeded and `javac` or Gradle tried to compile the generated codebase. Before looking at how our architecture solved them, let's examine the six hardest hurdles we hit along the way.

<div class="not-prose my-6 rounded-xl border border-zinc-200 bg-zinc-50/70 px-4 py-3 text-xs font-sans text-zinc-600 leading-relaxed">
  <strong class="text-zinc-900">Previously in Inside a Transpiler (Part 7 of 7):</strong> Beginning from the 7-stage pipeline in <a href="/en/blog/inside_a_transpiler_architecture/" class="underline text-zinc-800 hover:text-black">Part 1: Architecture</a> through <a href="/en/blog/inside_a_transpiler_eliminating_gotos/" class="underline text-zinc-800 hover:text-black">Part 3 (<code class="font-mono text-zinc-800">GOTO</code> elimination)</a> and <a href="/en/blog/inside_a_transpiler_parser_tracing/" class="underline text-zinc-800 hover:text-black">Part 6 (Parser Tracing)</a>, we now reach the final installment, where clean compiler design collides with real-world messes across 14,000+ legacy files (<a href="/en/blog/inside_a_transpiler_introduction/#the-series-roadmap" class="underline text-zinc-800 hover:text-black">Series Roadmap</a>).
</div>

---

## Part I: The Enterprise Hurdles

Enterprise codebases built over decades do not look like textbook examples. They carry OS quirks, dead code, and years of quick fixes.

## Hurdle 1: The Extensionless Filesystem and Unwanted Files

Modern repositories use file extensions (`.java`, `.ts`) to tell source code apart from config and docs. In MultiValue systems like Rocket UniData and UniVerse, **files have no extensions at all**.

A file named `PROCESS.PAYMENT` is a critical business program, and so is `PROCESS.ITEM`. Meanwhile, `__NOMAKE__` is an internal build flag, and `DOC` is a folder of release notes.

This created an immediate build problem:
* Certain files **had to be excluded** from transpilation because they were never meant to be compiled.
* Because files have no extension, non-code files like `__NOMAKE__` could not be filtered out by extension. When passed to the transpiler, the lexer choked on non-UniBasic tokens and aborted the build.
* At the same time, `$INCLUDE` fragments look identical to standalone programs. A file is an include fragment only because another file references it, not because of anything in its own syntax.

If the transpiler walked the directory tree blindly, it crashed on build flags or tried to compile include fragments as standalone classes.

## Hurdle 2: Ghost Calls and Compilation Errors in Generated Code

In a clean codebase, if program `A` calls program `B`, program `B` exists. In a thirty-year-old system touched by dozens of teams, the call graph has holes.

Years of partial cleanups left behind calls to files deleted in 1998, retired batch routines, or third-party libraries:

```basic
SUBROUTINE PROCESS.ORDER(ORDER.ID, STATUS)
    CALL VALIDATE.CUSTOMER(ORDER.ID, CUST.STATUS)
    CALL OBSOLETE.SYNC(ORDER.ID)
    CALL LOG.TRANSACTION(ORDER.ID)
RETURN
```

When scanning the repository, `OBSOLETE.SYNC` simply does not exist on disk.

This left us with two bad options:
* If the semantic analyzer treated missing targets as a fatal error, transpilation stopped across thousands of programs.
* If the transpiler emitted `ObsoleteSync.newInstance().obsoleteSync(orderId);`, **the generated Java code failed to compile** because `ObsoleteSync` did not exist.

## Hurdle 3: Short 1980s Names and Lost Business Context

Operating systems in the 1980s enforced 8-character filename limits, and developers wrote short uppercase abbreviations. Core subroutines had names like `ACCT.BAL`, with parameters named `ACT.NO`, `P1`, and `STAT.CD`.

Look at what happens when a transpiler translates those names as-is:

```java
// Mechanical Translation: Compiles, but unreadable
package com.generated;

public class AcctBal {
    public static AcctBal newInstance() {
        return new AcctBal();
    }

    public void acctBal(UnibasicValue actNo, UnibasicValue p1, UnibasicValue statCd) {
        if (actNo.equalTo(UnibasicValue.from("TEST")).isTruthy()) {
            p1.set(UnibasicValue.from("OK"));
        }
    }
}
```

This code compiles, but it is hard for a human to read:
* Engineers debugging production issues cannot tell what `actNo`, `p1`, or `statCd` mean.
* Business domain meaning stays hidden behind old abbreviations.
* Call sites across the codebase keep unclear parameter orders, inviting subtle bugs.

## Hurdle 4: The 8,000+ Line Monolith Without Labels

In UniBasic, subroutines often contained internal label blocks invoked via `GOSUB LABEL`. In our transpiler architecture, each internal label block naturally transformed into its own Java `private` method:

```basic
SUBROUTINE CALCULATE.TAX(AMOUNT)
    GOSUB APPLY.SURCHARGE
    RETURN

APPLY.SURCHARGE:
    AMOUNT = AMOUNT * 1.05
    RETURN
```

In the generated Java class, `APPLY.SURCHARGE` becomes `private void applySurcharge()`. Because labels become separate private methods, programs with labels naturally split into smaller Java methods.

Across all 14,000 files, however, we found **seven huge routines over 8,000 lines long with no labels at all**. Over the years, developers kept appending business logic, calculations, and deeply nested `IF` blocks without ever adding a `GOSUB` label.

When converted to Java, **all 8,000+ lines landed inside one Java method**.

That hit a hard JVM limit:
* The Java Virtual Machine Specification caps a method's `code` array at **65,535 bytes** (64 KB).
* Because the 8,000-line routine had no labels to split into private methods, its single Java method produced over 100 KB of bytecode.
* The Java compiler (`javac`) stopped with a fatal compile error: `Error: Code too large`.

## Hurdle 5: The Flat Monolithic Package and Tangled Module Boundaries

Legacy UniBasic codebases are mostly flat: thousands of subroutines sit together in one shared folder without explicit namespaces.

A simple transpiler writes every generated file into one flat package (`package com.generated;`) inside one project. At more than 14,000 files, that breaks day-to-day engineering:

* **Slow incremental builds:** In one Gradle module with 14,000 Java classes, editing a widely used file forces a huge rebuild. Build times jump from seconds to minutes.
* **No team ownership:** Enterprise teams divide code by domain (`billing`, `customer`, `inventory`, `finance`). One flat package gives them no isolation or ownership boundaries.
* **Hidden dependency cycles:** Without module boundaries enforcing layers, programs call freely across domains. That creates tangled cross-dependencies that block isolated testing, independent deploys, and modular refactoring.

## Hurdle 6: Holding 14,000 Immutable ASTs in Heap Memory

We cannot stream programs through the transpiler one file at a time: **all 14,000+ programs must be parsed and collected in memory before SEMA can run**, primarily because of **type propagation** (along with cross-program passes like arity alignment).

For example, consider one subroutine calling another that takes a `MAT` array parameter:

```basic
SUBROUTINE CALCULATE.RATES(MAT RATES)
    ...
RETURN

SUBROUTINE PROCESS.BATCH(ITEMS)
    CALL CALCULATE.RATES(ITEMS)
RETURN
```

Looking at `PROCESS.BATCH` in isolation, nothing reveals the type of `ITEMS`. Only because `CALCULATE.RATES` expects `MAT RATES` at that parameter position does SEMA know that `ITEMS` at the call site must be an array (`UnibasicValue[]`). Resolving types across calls requires iterating over all 14,000+ ASTs together across the whole call graph.

Because every AST node in our transpiler is an immutable Java record, running 34 SEMA passes across the entire repository creates two kinds of memory pressure:
* **Repeated AST rebuilds:** Passes construct new statement lists as they transform programs.
* **Duplicated long-lived data:** For example, if a shared `$INCLUDE` file like `INCLUDE/COMMON.CONSTANTS` defines 100 `EQUATE` constants (`EQUATE TRUE TO 1`, `EQUATE STATUS.ACTIVE TO "A"`) and 5,000 programs include it, parsing creates **500,000 separate copies** of those identical `Statement.Equate` records. Meanwhile, millions of repeated identifier names and literal strings (such as `"STATUS.ACTIVE"`, `"ORDER.ID"`, and `"Y"`) alongside already-parsed raw source text remain pinned in tenured heap.

Without active memory management, whole-repository SEMA runs easily pushed past 2 GB of heap and risked `OutOfMemoryError`.

---

## Part II: The Architectural Solutions

When hitting these messy realities, fragile transpilers pile on ad-hoc flags, regex hacks, or special cases inside the core parser.

Our migration proved a cleaner principle:

> **No design can predict thirty years of legacy edge cases upfront. The value of a multi-pass transpiler is that each unexpected problem gets solved by an isolated pass, a targeted rule, or a local config change with zero impact on the rest of the pipeline.**

Because our pipeline kept strict stage boundaries, separate Source and Target ASTs, and composable micro-rewriters, we never had to hack our core parser or distort UniBasic behavior.

Instead, each hurdle was handled by an isolated pass, rule, or config at the right stage of the pipeline:

<div class="grid grid-cols-1 md:grid-cols-2 gap-4 my-8 font-sans">
  <div class="p-5 bg-gradient-to-br from-blue-50/50 via-white to-white border border-blue-200/80 rounded-2xl flex flex-col justify-between hover:shadow-md transition-all duration-300">
    <div>
      <div class="flex items-center gap-2.5 mb-2.5">
        <div class="w-8 h-8 rounded-lg bg-blue-100/80 border border-blue-200/60 flex items-center justify-center shrink-0">
          <svg class="w-4 h-4 text-blue-600" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" d="M3 7v10a2 2 0 002 2h14a2 2 0 002-2V9a2 2 0 00-2-2h-6l-2-2H5a2 2 0 00-2 2z"></path></svg>
        </div>
        <div>
          <div class="text-[10px] font-mono font-bold uppercase tracking-wider text-blue-600">Stage 1: Source Discovery</div>
          <div class="font-bold text-[15px] text-zinc-900 leading-snug">Hurdle 1: Non-Code Files & Exclusion</div>
        </div>
      </div>
      <p style="margin: 0;" class="text-[13.5px] text-zinc-600 leading-relaxed">
        <strong>The Shock:</strong> Files have no extensions; non-code files like <code>__NOMAKE__</code> could not be transpiled.<br/>
        <strong>The Solution:</strong> <code class="text-xs bg-blue-50 text-blue-800 px-1 py-0.5 rounded">ExclusionSet</code> glob matching with documented audit reasons.
      </p>
    </div>
  </div>
  <div class="p-5 bg-gradient-to-br from-purple-50/50 via-white to-white border border-purple-200/80 rounded-2xl flex flex-col justify-between hover:shadow-md transition-all duration-300">
    <div>
      <div class="flex items-center gap-2.5 mb-2.5">
        <div class="w-8 h-8 rounded-lg bg-purple-100/80 border border-purple-200/60 flex items-center justify-center shrink-0">
          <svg class="w-4 h-4 text-purple-600" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" d="M13.828 10.172a4 4 0 00-5.656 0l-4 4a4 4 0 105.656 5.656l1.102-1.101m-.758-4.899a4 4 0 005.656 0l4-4a4 4 0 00-5.656-5.656l-1.1 1.1"></path></svg>
        </div>
        <div>
          <div class="text-[10px] font-mono font-bold uppercase tracking-wider text-purple-600">Stages 4 & 5: SEMA & Transformer</div>
          <div class="font-bold text-[15px] text-zinc-900 leading-snug">Hurdle 2: Ghost Calls in Generated Code</div>
        </div>
      </div>
      <p style="margin: 0;" class="text-[13.5px] text-zinc-600 leading-relaxed">
        <strong>The Shock:</strong> Calls to deleted files caused compilation errors in generated Java code.<br/>
        <strong>The Solution:</strong> <code class="text-xs bg-purple-50 text-purple-800 px-1 py-0.5 rounded">MissingProgramCallRewriter</code> marks missing calls, which the Transformer converts directly into in-place Java comments.
      </p>
    </div>
  </div>
  <div class="p-5 bg-gradient-to-br from-amber-50/50 via-white to-white border border-amber-200/80 rounded-2xl flex flex-col justify-between hover:shadow-md transition-all duration-300">
    <div>
      <div class="flex items-center gap-2.5 mb-2.5">
        <div class="w-8 h-8 rounded-lg bg-amber-100/80 border border-amber-200/60 flex items-center justify-center shrink-0">
          <svg class="w-4 h-4 text-amber-600" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" d="M7 7h.01M7 3h5c.512 0 1.024.195 1.414.586l7 7a2 2 0 010 2.828l-7 7a2 2 0 01-2.828 0l-7-7A1.994 1.994 0 013 12V7a4 4 0 014-4z"></path></svg>
        </div>
        <div>
          <div class="text-[10px] font-mono font-bold uppercase tracking-wider text-amber-600">Stage 5: The Transformer</div>
          <div class="font-bold text-[15px] text-zinc-900 leading-snug">Hurdle 3: Short 1980s Naming</div>
        </div>
      </div>
      <p style="margin: 0;" class="text-[13.5px] text-zinc-600 leading-relaxed">
        <strong>The Shock:</strong> Old 8-character abbreviations (<code>ACCT.BAL</code>, <code>P1</code>) produce unreadable Java.<br/>
        <strong>The Solution:</strong> <code class="text-xs bg-amber-50 text-amber-800 px-1 py-0.5 rounded">DomainRegistry</code> to rename signatures, call sites, and all body usages.
      </p>
    </div>
  </div>
  <div class="p-5 bg-gradient-to-br from-emerald-50/50 via-white to-white border border-emerald-200/80 rounded-2xl flex flex-col justify-between hover:shadow-md transition-all duration-300">
    <div>
      <div class="flex items-center gap-2.5 mb-2.5">
        <div class="w-8 h-8 rounded-lg bg-emerald-100/80 border border-emerald-200/60 flex items-center justify-center shrink-0">
          <svg class="w-4 h-4 text-emerald-600" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" d="M19 11H5m14 0a2 2 0 012 2v6a2 2 0 01-2 2H5a2 2 0 01-2-2v-6a2 2 0 012-2m14 0V9a2 2 0 00-2-2M5 11V9a2 2 0 012-2m0 0V5a2 2 0 012-2h6a2 2 0 012 2v2M7 7h10"></path></svg>
        </div>
        <div>
          <div class="text-[10px] font-mono font-bold uppercase tracking-wider text-emerald-600">Stage 6: Fact Promotion</div>
          <div class="font-bold text-[15px] text-zinc-900 leading-snug">Hurdle 4: 8,000+ Lines Without Labels</div>
        </div>
      </div>
      <p style="margin: 0;" class="text-[13.5px] text-zinc-600 leading-relaxed">
        <strong>The Shock:</strong> Long routines without labels hit the JVM 64 KB method bytecode limit.<br/>
        <strong>The Solution:</strong> <code class="text-xs bg-emerald-50 text-emerald-800 px-1 py-0.5 rounded">LongClassSplitter</code> targets the seven outlier routines registered in <code class="text-xs bg-emerald-50 text-emerald-800 px-1 py-0.5 rounded">LongProgramSet</code>, restructuring them into chained private methods with <code class="text-xs bg-emerald-50 text-emerald-800 px-1 py-0.5 rounded">FieldCollector</code>.
      </p>
    </div>
  </div>
  <div class="p-5 bg-gradient-to-br from-indigo-50/50 via-white to-white border border-indigo-200/80 rounded-2xl flex flex-col justify-between hover:shadow-md transition-all duration-300">
    <div>
      <div class="flex items-center gap-2.5 mb-2.5">
        <div class="w-8 h-8 rounded-lg bg-indigo-100/80 border border-indigo-200/60 flex items-center justify-center shrink-0">
          <svg class="w-4 h-4 text-indigo-600" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" d="M4 6a2 2 0 012-2h2a2 2 0 012 2v2a2 2 0 01-2 2H6a2 2 0 01-2-2V6zM14 6a2 2 0 012-2h2a2 2 0 012 2v2a2 2 0 01-2 2h-2a2 2 0 01-2-2V6zM4 16a2 2 0 012-2h2a2 2 0 012 2v2a2 2 0 01-2 2H6a2 2 0 01-2-2v-2zM14 16a2 2 0 012-2h2a2 2 0 012 2v2a2 2 0 01-2 2h-2a2 2 0 01-2-2v-2z"></path></svg>
        </div>
        <div>
          <div class="text-[10px] font-mono font-bold uppercase tracking-wider text-indigo-600">Stage 7 & Shell Tooling</div>
          <div class="font-bold text-[15px] text-zinc-900 leading-snug">Hurdle 5: Flat Package & Module Boundaries</div>
        </div>
      </div>
      <p style="margin: 0;" class="text-[13.5px] text-zinc-600 leading-relaxed">
        <strong>The Shock:</strong> Dumping 14,000 files into one flat package slows builds and breaks team boundaries.<br/>
        <strong>The Solution:</strong> The transpiler uses <code class="text-xs bg-indigo-50 text-indigo-800 px-1 py-0.5 rounded">ModuleLayout</code> to emit classes into module paths (<code class="text-xs bg-indigo-50 text-indigo-800 px-1 py-0.5 rounded">&lt;module&gt;/src/main/java/&lt;package&gt;/&lt;file&gt;.java</code>), while the companion <code class="text-xs bg-indigo-50 text-indigo-800 px-1 py-0.5 rounded">shell</code> module provides <code class="text-xs bg-indigo-50 text-indigo-800 px-1 py-0.5 rounded">assemble</code> to create Gradle builds and wire module dependencies.
      </p>
    </div>
  </div>
  <div class="p-5 bg-gradient-to-br from-rose-50/50 via-white to-white border border-rose-200/80 rounded-2xl flex flex-col justify-between hover:shadow-md transition-all duration-300">
    <div>
      <div class="flex items-center gap-2.5 mb-2.5">
        <div class="w-8 h-8 rounded-lg bg-rose-100/80 border border-rose-200/60 flex items-center justify-center shrink-0">
          <svg class="w-4 h-4 text-rose-600" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" d="M9 3v2m6-2v2M9 19v2m6-2v2M5 9H3m2 6H3m18-6h-2m2 6h-2M7 19h10a2 2 0 002-2V7a2 2 0 00-2-2H7a2 2 0 00-2 2v10a2 2 0 002 2zM9 9h6v6H9V9z"></path></svg>
        </div>
        <div>
          <div class="text-[10px] font-mono font-bold uppercase tracking-wider text-rose-600">Stages 1, 2 & 4: Memory Management</div>
          <div class="font-bold text-[15px] text-zinc-900 leading-snug">Hurdle 6: Whole-Repo Heap Pressure</div>
        </div>
      </div>
      <p style="margin: 0;" class="text-[13.5px] text-zinc-600 leading-relaxed">
        <strong>The Shock:</strong> Holding 14,000 ASTs, inlined includes, and duplicate strings during SEMA pushed heap demand above 2 GB.<br/>
        <strong>The Solution:</strong> <code class="text-xs bg-rose-50 text-rose-800 px-1 py-0.5 rounded">EquateInterner</code>, single-pass <code class="text-xs bg-rose-50 text-rose-800 px-1 py-0.5 rounded">TranspileableSources</code>, and <code class="text-xs bg-rose-50 text-rose-800 px-1 py-0.5 rounded">-XX:+UseStringDeduplication</code>.
      </p>
    </div>
  </div>
</div>

---

## Solution 1: Exclusion Governance with `ExclusionSet`

To handle the reality that files had no extensions and non-code files like `__NOMAKE__` could not be transpiled, we introduced policy-driven governance into **Stage 1 (Source Discovery)**.

### External Exclusion Declarations

Rather than hardcoding file filters in Java, exclusions are defined in `exclusions.json`:

```json
{
  "exclusions": [
    {
      "path": "**/__NOMAKE__",
      "reason": "Internal UniData build marker file that cannot be transpiled"
    },
    {
      "path": "INCLUDE/TEMP.SESSION.INCLUDE",
      "reason": "Orphaned include fragment not referenced by any program"
    },
    {
      "path": "DOCS/**",
      "reason": "Documentation directory"
    }
  ]
}
```

In `ExclusionSet`, each glob pattern compiles into a `PathMatcher`:

```java
// Note: Code trimmed for brevity
package com.unibasictojava.transpiler.catalogue;

public final class ExclusionSet {

    public record Exclusion(String path, String reason) { }
    private record Matcher(PathMatcher pathMatcher, String reason) { }

    private final List<Matcher> matchers;

    public ExclusionSet(List<Exclusion> exclusions) {
        this.matchers = exclusions.stream()
                .map(e -> new Matcher(FileSystems.getDefault().getPathMatcher("glob:" + e.path()), e.reason()))
                .toList();
    }

    public Optional<String> reasonFor(Path relativePath) {
        for (Matcher matcher : matchers) {
            if (matcher.pathMatcher().matches(relativePath)) {
                return Optional.of(matcher.reason());
            }
        }
        return Optional.empty();
    }
}
```

### How SourceDiscovery Enforces Exclusions Before Tokenization

In `SourceDiscovery`, the exclusion set is consulted directly during the filesystem walk. Unwanted files like `__NOMAKE__` are discarded upfront, before any file content is read or passed to the lexer:

```java
// Note: Code trimmed for brevity
package com.unibasictojava.transpiler.source.discovery;

import com.unibasictojava.transpiler.catalogue.ExclusionSet;

public final class SourceDiscovery {

    private final ExclusionSet exclusionSet;
    private final Walker walker;

    private Set<Path> walk(Path root) {
        if (!Files.isDirectory(root)) {
            return Set.of();
        }
        Path absoluteRoot = root.toAbsolutePath().normalize();
        try (var paths = this.walker.walk(root)) {
            return paths
                    .filter(Files::isRegularFile)
                    .filter(path -> !path.getFileName().toString().startsWith(".")) // ignore files like .DS_Store
                    .map(path -> path.toAbsolutePath().normalize())
                    .filter(path -> !this.isExcluded(absoluteRoot.relativize(path))) // exclude before reading
                    .collect(Collectors.toUnmodifiableSet());
        } catch (IOException e) {
            throw new UncheckedIOException(e);
        }
    }

    private boolean isExcluded(Path relativePath) {
        Optional<String> reason = this.exclusionSet.reasonFor(relativePath);
        reason.ifPresent(text -> System.out.println("WARNING: excluded " + relativePath + ": " + text));
        return reason.isPresent();
    }
}
```

Notice what happens in `walk()`:
1. **Early filtering before I/O:** `!this.isExcluded(...)` checks the path name itself. Files matching exclusion rules are never read from disk and never reach the lexer or parser.
2. **Audit trail:** When `isExcluded()` matches a path, it logs the reason (`WARNING: excluded ...`). That feeds into an **Automated Migration Audit Report**, so every skipped file has a recorded reason instead of disappearing silently.

---

## Solution 2: Dropped Call Transformation with `MissingProgramCallRewriter`

To solve Hurdle 2 (calls to deleted files breaking Java compilation), we added a multi-stage pass across **Semantic Analysis (SEMA)**, **The Transformer**, and **The Emitter**.

### Two Paths for Missing Programs

Because the target file does not exist on disk, calling `CALL OBSOLETE.SYNC` in the old system would have failed at runtime. When generating Java code, we had two choices:

1. **Option 1: Throw an exception in emitted code.** Emit a runtime failure at the call site (for example, `throw new UnibasicProgramNotFoundException("CALL OBSOLETE.SYNC failed: program missing on disk");`).
2. **Option 2: Drop the call with an in-place comment.** Replace the call with a Java comment recording the skipped call and its reason.

The domain team chose Option 2 for production. Even though dropping calls is silent at runtime, the team verified that these obsolete calls were dead code that should not crash batch jobs.

Personally, I would have preferred Option 1 so missing routines fail fast. Still, a production transpiler has to respect domain decisions and support them cleanly.

### Transforming Dropped Calls to In-Place Comments

Our architecture implemented the team's chosen approach cleanly through inter-stage cooperation:

1. **The External Catalog (`MissingProgramSet`):** Known missing files and their business justifications are declared in `missing-programs.json`:
   ```json
   {
     "missingPrograms": [
       {
         "name": "OBSOLETE.SYNC",
         "reason": "Decommissioned synchronization routine; replaced by SYNC.SERVICE.V2"
       }
     ]
   }
   ```

2. **The SEMA Pass (`MissingProgramCallRewriter`):** A pass in `SemanticAnalyser` walks the `source.ast`. When it encounters a `Statement.Call` matching the catalog, it replaces the call with a typed `Statement.DroppedCall`:

   ```java
   // Note: Code trimmed for brevity
   package com.unibasictojava.transpiler.source.sema.call;

   public final class MissingProgramCallRewriter implements RecursiveStatementRewriteVisitor {

       private final MissingProgramSet missingProgramSet;

       public MissingProgramCallRewriter(MissingProgramSet missingProgramSet) {
           this.missingProgramSet = missingProgramSet;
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

3. **Transforming to Java Comments (`DroppedCallTransformer`):** The Transformer converts `source.ast.Statement.DroppedCall` into a Java `target.ast.Statement.Comment`:

   ```java
   // Note: Code trimmed for brevity
   package com.unibasictojava.transpiler.transformer.call;

   public final class DroppedCallTransformer extends Transformer {

       @Override
       public Statement transform(com.unibasictojava.transpiler.source.ast.Statement statement) {
           Statement.DroppedCall droppedCall = (Statement.DroppedCall) statement;
           return new Statement.Comment(
               "CALL " + droppedCall.programName() + " dropped: " + droppedCall.reason()
           );
       }
   }
   ```

4. **Pure Serialization:** The Emitter outputs the comment directly at the call site:

   ```java
   // Generated Java Output
   public void processOrder(UnibasicValue orderId, UnibasicValue status) {
       ValidateCustomer.newInstance().validateCustomer(orderId, custStatus);
       // CALL OBSOLETE.SYNC dropped: Decommissioned synchronization routine; replaced by SYNC.SERVICE.V2
       LogTransaction.newInstance().logTransaction(orderId);
   }
   ```

The generated Java code compiles cleanly without missing symbol errors, dead call locations are documented in place for auditors, and zero hacks leak into the core pipeline.

---

## Solution 3: Restoring Domain Semantics with `DomainRegistry`

To solve Hurdle 3 (short 1980s abbreviations producing unreadable Java), the transpiler reads an optional `domain-registry.json`:

```json
{
  "basePackage": "com.example.enterprise",
  "files": [
    {
      "fileName": "ACCT.BAL",
      "package": "finance.accounting",
      "module": "billing",
      "className": "AccountBalanceCalculator",
      "methodName": "calculateBalance",
      "parameterMapping": {
        "ACT.NO": "accountNumber",
        "P1": "balanceAmount",
        "STAT.CD": "statusCode"
      }
    }
  ]
}
```

### Synchronizing Signatures, Usages, and Call Sites

Applying domain semantics across millions of lines of code requires synchronizing three distinct elements:

#### 1. Class and Method Declarations (`SubroutineTransformer`)

During AST transformation, `SubroutineTransformer` consults `DomainRegistry` via `ResolvedTarget`:

```java
// Note: Code trimmed for brevity
ResolvedTarget resolvedTarget = ResolvedTarget.from(session.currentFileName(), domainRegistry);

return Statement.Class.withoutFields(
    resolvedTarget.packageName(), // com.example.enterprise.finance.accounting
    resolvedTarget.className(),   // AccountBalanceCalculator
    methods                       // public void calculateBalance(...)
);
```

The class is placed in its designated subpackage and mapped to its assigned Gradle module (`billing`).

#### 2. Parameter Definitions and Expression References (`VariableNameTransformerRule`)

Renaming parameters in a method signature is straightforward. The critical challenge is renaming **every single usage of that parameter throughout the method body**, while leaving local variables and standard library calls untouched.

This is executed by `VariableNameTransformerRule`, which implements `RecursiveExpressionVisitor`:

```java
// Note: Code trimmed for brevity
package com.unibasictojava.transpiler.transformer.rules;

public final class VariableNameTransformerRule implements TransformerRule, RecursiveExpressionVisitor {

    private final DomainRegistryStrategy domainRegistryStrategy;
    private final MechanicalCaseStrategy mechanicalCaseStrategy;

    @Override
    public Expression visit(Expression.Identifier expression) {
        String javaName = this.domainRegistryStrategy.resolve(expression.name())
                .orElseGet(() -> this.mechanicalCaseStrategy.resolve(expression.name()));

        return new Expression.Identifier(javaName, expression.type());
    }
}
```

The resolution follows a strict priority:
1. **`DomainRegistryStrategy`:** Checks if the identifier is mapped in `parameterMapping`. If `P1` is registered as `balanceAmount`, every read and write to `P1` becomes `balanceAmount`.
2. **`MechanicalCaseStrategy`:** If unmapped, gracefully converts the identifier to idiomatic camelCase (`TOTAL.COUNT` becomes `totalCount`).
3. **Standard Library Protection:** Standard library functions (like `LEN(STRING)`) are preserved so a parameter named `LEN` mapped to `maximumLength` does not rename the function call `LEN(...)`.

#### 3. Cross-Module Call Sites (`CallTransformer`)

Every generated Java class exposes a `public static ClassName newInstance()` factory (added by `NewInstanceMethodAppender`, the final Fact Promotion pass). When another program calls the subroutine (`CALL ACCT.BAL(MY.ACCOUNT, BALANCE, STATUS)`), `CallTransformer` queries `DomainRegistry` using the target subroutine's file name (`ACCT.BAL`) and rewrites the call to invoke the entry method on a fresh instance via `AccountBalanceCalculator.newInstance().calculateBalance(...)`:

```java
// Generated Clean Domain Java
package com.example.enterprise.finance.accounting;

public class AccountBalanceCalculator {

    public static AccountBalanceCalculator newInstance() {
        return new AccountBalanceCalculator();
    }

    public void calculateBalance(
            UnibasicValue accountNumber, 
            UnibasicValue balanceAmount, 
            UnibasicValue statusCode) {

        if (accountNumber.equalTo(UnibasicValue.from("TEST")).isTruthy()) {
            balanceAmount.set(UnibasicValue.from("OK"));
        }
    }
}
```

```java
// At the call site, generated by CallTransformer:
AccountBalanceCalculator.newInstance().calculateBalance(myAccount, balance, status);
```

By handling identifier renaming in a visitor rule backed by `DomainRegistry`, the transpiler turns old procedural abbreviations into readable Java names.

---

## Solution 4: Targeted Fact Promotion with `LongClassSplitter`

To solve Hurdle 4 (routines without labels hitting the JVM 64 KB method limit), we added structural AST splitting during **Fact Promotion (Stage 6)**.

Across all 14,000+ files, we found **exactly seven files** with this pattern: routines over 8,000 lines long with no subroutine labels.

When an edge case affects only seven files out of 14,000, writing global AST-splitting heuristics for the whole codebase is a bad trade. It could break the other 13,993 programs. Instead, we use explicit config: an external list called `LongProgramSet` paired with a Fact Promotion pass (`LongClassSplitter`) that runs **only on those seven programs**.

### External Governance with `LongProgramSet`

Rather than guessing how to partition code automatically, the seven outlier files and their structural partitions are declared in `long-programs.json`:

```json
{
  "longPrograms": [
    {
      "name": "REPORT.PROCESSOR",
      "topLevelParts": 4,
      "reason": "8,200 line monolithic routine without labels"
    }
  ]
}
```

The configuration is straightforward: `topLevelParts` explicitly defines how many sequential slices to divide the top-level AST statements into (for example, partitioning an 8,200-line routine into four parts of approximately 2,000 lines each).

### A Selective Pass in Fact Promotion

In our pipeline, `LongClassSplitter` runs during **Fact Promotion (Stage 6)**. 

When `FactPromoter` processes a class, `LongClassSplitter` consults `LongProgramSet`:
* If the program is **not** present in `LongProgramSet`, `LongClassSplitter` returns the class completely untouched. For 13,993 programs, it is an absolute no-op, preserving zero overhead and zero risk of AST mutation.
* Only when a program matches an entry in `LongProgramSet` does `LongClassSplitter` activate to reshape the class.

### Why This Must Be Solved in the Target AST

In UniBasic, an 8,000-line routine is completely valid. UniBasic engines run scripts sequentially with no cap on subroutine size. The 65,535-byte method limit is purely a **Java domain problem** imposed by the JVM (`Code too large`).

Splitting long routines in the Source AST (`source.ast`) would be the wrong place: it leaks JVM bytecode limits into the UniBasic source model.

Because we keep a separate **Target AST** (`target.ast`), we solve this where it belongs: in the target domain during Fact Promotion (Stage 6), after the code has already been converted into Java classes, methods, and statements.

### How the Structural Transformation is Achieved

The mechanism is direct: we split the Target AST method's statements into N parts (configured by `topLevelParts`), and append a call from each part to the next.

<div class="my-8 rounded-2xl border border-zinc-200/80 bg-zinc-50/50 p-5 md:p-6 font-sans shadow-xs">
  <div class="flex items-center gap-3 mb-5">
    <div class="w-9 h-9 rounded-xl bg-emerald-100/80 border border-emerald-200/60 flex items-center justify-center shrink-0">
      <svg class="w-5 h-5 text-emerald-600" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" d="M8 7v8a2 2 0 002 2h6M8 7V5a2 2 0 012-2h4.586a1 1 0 01.707.293l4.414 4.414a1 1 0 01.293.707V15a2 2 0 01-2 2H6a2 2 0 00-2 2v10a2 2 0 002 2h8a2 2 0 002-2v-2"></path></svg>
    </div>
    <div>
      <div class="text-[11px] font-mono font-bold uppercase tracking-wider text-emerald-600">Stage 6: Fact Promotion Visualized</div>
      <div class="text-[17px] font-bold text-zinc-900 leading-snug">Target AST Statement Slicing & Chained Invocation</div>
    </div>
  </div>
  <div class="grid grid-cols-1 lg:grid-cols-12 gap-5 items-stretch">
    <div class="lg:col-span-5 p-4 rounded-xl border border-rose-200 bg-white flex flex-col justify-between shadow-xs">
      <div>
        <div class="flex items-center justify-between mb-3">
          <span class="text-[11px] font-mono font-bold uppercase tracking-wider text-rose-600">Target AST: Before</span>
          <span class="text-[11px] font-bold px-2 py-0.5 rounded-full bg-rose-100 text-rose-700">Fails JVM Limit</span>
        </div>
        <div class="p-3.5 bg-rose-50/60 rounded-lg border border-rose-100 mb-3">
          <div class="font-mono text-xs font-bold text-zinc-800 mb-1">public void reportProcessor(...)</div>
          <div class="text-xs text-zinc-500 mb-2 font-mono">8,200 Top-Level AST Statements</div>
          <div class="w-full bg-rose-200/80 rounded-full h-2 mb-2">
            <div class="bg-rose-500 h-2 rounded-full w-full"></div>
          </div>
          <p style="margin: 0;" class="text-[11.5px] text-rose-800 font-mono">
            Method bytecode: ~92 KB &gt; 64 KB
          </p>
        </div>
      </div>
      <div class="p-2.5 rounded-lg bg-rose-100/70 border border-rose-200/80 flex items-center gap-2">
        <svg class="w-4 h-4 text-rose-600 shrink-0" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" d="M12 8v4m0 4h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z"></path></svg>
        <span class="text-xs font-medium text-rose-900 font-mono">Compilation Error: Code too large</span>
      </div>
    </div>
    <div class="hidden lg:flex lg:col-span-1 items-center justify-center">
      <div class="w-8 h-8 rounded-full bg-emerald-100 border border-emerald-200 flex items-center justify-center text-emerald-700">
        <svg class="w-4 h-4" fill="none" stroke="currentColor" stroke-width="2.5" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" d="M13 7l5 5m0 0l-5 5m5-5H6"></path></svg>
      </div>
    </div>
    <div class="lg:col-span-6 p-4 rounded-xl border border-emerald-200 bg-white flex flex-col justify-between shadow-xs">
      <div>
        <div class="flex items-center justify-between mb-3">
          <span class="text-[11px] font-mono font-bold uppercase tracking-wider text-emerald-600">Target AST: After (N = 4 Parts)</span>
          <span class="text-[11px] font-bold px-2 py-0.5 rounded-full bg-emerald-100 text-emerald-800">Passes JVM Limit</span>
        </div>
        <div class="p-2.5 bg-emerald-50/70 rounded-lg border border-emerald-100 mb-3">
          <div class="text-[10.5px] font-mono font-bold uppercase tracking-wider text-emerald-700 mb-1">FieldCollector Promoted Fields</div>
          <div class="font-mono text-xs text-emerald-950 font-semibold">private UnibasicValue accountTotal, recordCount;</div>
        </div>
        <div class="space-y-2">
          <div class="p-2.5 rounded-lg border border-zinc-200/90 bg-zinc-50/60">
            <div class="flex items-center justify-between text-xs mb-1">
              <span class="font-mono font-bold text-zinc-900">reportProcessor(...)</span>
              <span class="text-[10.5px] text-zinc-500 font-mono">AST Statements 1 to 2,050</span>
            </div>
            <div class="flex items-center gap-1.5 text-[11px] font-mono text-emerald-700 font-medium">
              <span>&#8627; Injected Call:</span>
              <code class="bg-emerald-100/70 text-emerald-900 px-1 py-0.2 rounded">this.reportProcessorPart1();</code>
            </div>
          </div>
          <div class="p-2.5 rounded-lg border border-zinc-200/90 bg-zinc-50/60">
            <div class="flex items-center justify-between text-xs mb-1">
              <span class="font-mono font-bold text-zinc-900">private reportProcessorPart1()</span>
              <span class="text-[10.5px] text-zinc-500 font-mono">AST Statements 2,051 to 4,100</span>
            </div>
            <div class="flex items-center gap-1.5 text-[11px] font-mono text-emerald-700 font-medium">
              <span>&#8627; Injected Call:</span>
              <code class="bg-emerald-100/70 text-emerald-900 px-1 py-0.2 rounded">this.reportProcessorPart2();</code>
            </div>
          </div>
          <div class="p-2.5 rounded-lg border border-zinc-200/90 bg-zinc-50/60">
            <div class="flex items-center justify-between text-xs mb-1">
              <span class="font-mono font-bold text-zinc-900">private reportProcessorPart2()</span>
              <span class="text-[10.5px] text-zinc-500 font-mono">AST Statements 4,101 to 6,150</span>
            </div>
            <div class="flex items-center gap-1.5 text-[11px] font-mono text-emerald-700 font-medium">
              <span>&#8627; Injected Call:</span>
              <code class="bg-emerald-100/70 text-emerald-900 px-1 py-0.2 rounded">this.reportProcessorPart3();</code>
            </div>
          </div>
          <div class="p-2.5 rounded-lg border border-zinc-200/90 bg-zinc-50/60">
            <div class="flex items-center justify-between text-xs mb-1">
              <span class="font-mono font-bold text-zinc-900">private reportProcessorPart3()</span>
              <span class="text-[10.5px] text-zinc-500 font-mono">AST Statements 6,151 to 8,200</span>
            </div>
            <div class="text-[11px] font-mono text-zinc-600 flex items-center gap-1.5">
              <span class="text-emerald-600 font-bold">&#10003;</span>
              <span>Final slice executes and returns</span>
            </div>
          </div>
        </div>
      </div>
      <div class="mt-3 p-2 rounded-lg bg-emerald-50 border border-emerald-100 flex items-center justify-between text-xs text-emerald-900 font-mono">
        <span>Bytecode per method: &lt; 23 KB</span>
        <span class="font-bold text-emerald-700">Cleanly Compiles &#10003;</span>
      </div>
    </div>
  </div>
</div>

Slicing statements by count might sound risky at first glance: what if statement 2,050 falls in the middle of an `IF` condition or a loop body?

Because the transpiler operates on the **Target AST**, the method body is represented as a `List<Statement>`. Slicing the method is as straightforward as partitioning a Java `ArrayList` or `LinkedList` into N sublists. **Each slot in that list represents an entire, self-contained AST statement node** (whether that statement is a simple assignment, a method call, or a composite structure like an entire `IF ... ELSE` block, `FOR` loop, or `WHILE` loop). Because each composite block is an indivisible node in the statement list, an `IF` statement or loop is never cut in half.

`LongClassSplitter` coordinates this transformation in three simple steps:

1. **Partitioning the Statement List:** The visitor divides the `List<Statement>` into N parts based on `topLevelParts`.
2. **Sequential Chaining:** The public entry method retains the first slice and appends an injected call to `this.reportProcessorPart1()`. Each subsequent private part executes its slice and calls the next part in order, with external call sites remaining completely unaware that execution is partitioned internally.
3. **Preserving State with `FieldCollector`:** When statements are partitioned across multiple methods, local variables declared in earlier slices would fall out of scope in later slices. Rather than passing dozens of arguments through method signatures, `FieldCollector` inspects the Target AST, identifies variables referenced across multiple parts, and promotes them to private class fields:

```java
// Generated Java
public class ReportProcessor {

    // Variables promoted to class fields by FieldCollector
    private UnibasicValue accountTotal;
    private UnibasicValue recordCount;

    public static ReportProcessor newInstance() {
        return new ReportProcessor();
    }

    public void reportProcessor(UnibasicValue customerId) {
        this.accountTotal = UnibasicValue.from(0);
        this.recordCount = UnibasicValue.from(0);
        // Statements 1 to 2,050...
        this.reportProcessorPart1();
    }

    private void reportProcessorPart1() {
        // Statements 2,051 to 4,100 (accesses fields directly)...
        this.accountTotal = this.accountTotal.add(UnibasicValue.from(100));
        this.reportProcessorPart2();
    }

    private void reportProcessorPart2() {
        // Statements 4,101 to 6,150...
        this.reportProcessorPart3();
    }

    private void reportProcessorPart3() {
        // Statements 6,151 to 8,200 (concludes execution)...
    }
}
```

State flows cleanly through instance fields across the chained methods. Each method's bytecode stays well below 64 KB, and all seven label-free programs compile cleanly into Java.

---

## Solution 5: Gradle Multi-Module Packaging and Dependency Discovery

To solve Hurdle 5 (where dumping 14,000 files into a flat package inside one monolithic module makes incremental compilation and team ownership impossible), our architecture separates responsibilities cleanly across two distinct projects: the **`transpiler`** and the companion **`shell`**.

### The Division of Responsibilities: `transpiler` vs. `shell`

In our codebase, the work is divided across decoupled Gradle modules:
* **`transpiler`:** The core engine that processes legacy UniBasic code through the 7-stage transpilation pipeline. It parses, enriches, rewrites, and emits Java source files directly into a Gradle-compatible multi-module folder structure. The transpiler's responsibility strictly ends with emitting source files: it does not generate build scripts or resolve build-level dependency graphs.
* **`shell`:** A companion project (a Gradle module) that provides the user-facing CLI. It provides commands for transpilation, compilation verification, and the automated assembly of multi-module Gradle projects with discovered inter-module dependencies.

### 1. What the Transpiler Does: Emitting Module Layouts

During **Stage 7 (Emission)**, the transpiler materializes each generated class directly into its designated Gradle module directory rather than dumping all files into a single flat folder:

```
<outputDirectory>/<module>/src/main/java/<package path>/<ClassName>.java
```

The module assignment is declared in `domain-registry.json` alongside the Java package:

```json
{
  "files": [
    {
      "fileName": "ACCT.BAL",
      "package": "finance.accounting",
      "module": "billing",
      "className": "AccountBalanceCalculator",
      "methodName": "calculateBalance"
    }
  ]
}
```

If an entry does not declare an explicit module, `DomainRegistry` assigns it to a default application module (`app`).

The target folder structure is governed by `ModuleLayout`:

```java
// Note: Code trimmed for brevity
package com.unibasictojava.transpiler.target.output;

final class ModuleLayout {

    private static final Path SOURCE_FOLDER = Path.of("src", "main", "java");

    private ModuleLayout() { }

    /** The folder, under outputDirectory, of the files of packageName in moduleName. */
    static Path packageDirectory(Path outputDirectory, String moduleName, String packageName) {
        return outputDirectory
                .resolve(moduleName)
                .resolve(SOURCE_FOLDER)
                .resolve(packageName.replace('.', '/'));
    }
}
```

During emission, the transpiler consults `DomainRegistry` and uses `ModuleLayout` to write each class to disk. For our `ACCT.BAL` subroutine, the rendered Java class is written directly to:

```
output/billing/src/main/java/com/example/enterprise/finance/accounting/AccountBalanceCalculator.java
```

### 2. What the Shell Does: `transpile`, `compile`, and `assemble`

Having the transpiler emit files into `<module>/src/main/java/<package path>/` creates the physical folder hierarchy, but a working Gradle build requires build descriptors (`settings.gradle` and modular `build.gradle` files) declaring inter-module project dependencies. In a legacy system of 14,000 files, manually maintaining build configurations across dozens of modules is impossible.

The companion **`shell`** module hosts the CLI and provides three primary commands:
* **`transpile`:** Invokes the transpiler pipeline, converting UniBasic sources into Java files placed in their module directory layouts.
* **`compile`:** Runs stubs generation and transpilation, and then compiles the emitted Java classes to bytecode across all modules to verify that all symbols and types resolve cleanly.
* **`assemble`:** Internally invokes `transpile`, and then performs the full assembly into Gradle modules. It analyzes the emitted Java code across modules, identifies dependencies between modules, and generates the Gradle build files (`settings.gradle` and `build.gradle` per module).

### How the `assemble` Command Works

When `assemble` runs, it executes the multi-module assembly through four coordinated steps:

#### 1. Invoking Transpilation
The command first calls `transpile` internally, which runs the full 7-stage transpiler pipeline and emits all 14,000 files into their respective `<module>/src/main/java/...` folders via `ModuleLayout`.

#### 2. Scanning Usages and Identifying Dependencies
The command inspects the emitted Java classes across modules (via `import` declarations and `.newInstance()` calls) and identifies module dependencies directly from their output folder paths:

```java
package com.example.enterprise.finance.ledger;

import com.example.enterprise.finance.accounting.AccountBalanceCalculator;

public class GeneralLedgerService {
    public void generalLedgerService(UnibasicValue accountId, UnibasicValue balance, UnibasicValue status) {
        // Usage detected: GeneralLedgerService depends on AccountBalanceCalculator via newInstance()
        AccountBalanceCalculator.newInstance().calculateBalance(accountId, balance, status);
    }
}
```

* Calling class `GeneralLedgerService` lives under `finance/src/main/java/...`, so it belongs to module `finance`.
* Target subroutine `AccountBalanceCalculator` lives under `billing/src/main/java/...`, so it belongs to module `billing`.
* Therefore, the `finance` module requires an explicit project dependency on `:billing` (alongside the shared `:catalogue` module).

#### 3. Generating `settings.gradle` and `build.gradle`
With all inter-module dependencies discovered, the command generates the root `settings.gradle` file and individual `build.gradle` files for each module:

```groovy
// settings.gradle
rootProject.name = 'enterprise-modernization'
include 'app', 'billing', 'catalogue', 'core', 'customer', 'finance'
```

```groovy
// finance/build.gradle
plugins {
    id 'java-library'
}

dependencies {
    implementation project(':catalogue')
    implementation project(':billing')
    implementation project(':core')
    implementation project(':transpiler-runtime')
}
```

#### 4. Cycle Detection and Build Enforcement
Gradle strictly prohibits circular project dependencies: if `billing` calls a routine in `finance` while `finance` calls a routine in `billing`, Gradle cannot evaluate or build the project. The dependency analyzer detects cycles upfront and immediately fails the `assemble` command with a diagnostic report detailing the circular loop. Development teams can then extract shared routines or data models into a common module before re-running assembly.

### The Operational Impact

By uniting the transpiler's module layout emission with the shell's `assemble` command:
* **Drastically reduced build times:** Gradle's build cache and worker parallelization (`gradle build --parallel`) compile independent modules concurrently. An edit in `finance` only recompiles that module rather than the entire 14,000-file codebase, reducing developer turnaround times from minutes to seconds.
* **Autonomous team ownership:** Engineering teams take clear ownership of isolated Gradle subprojects (such as `billing`, `finance`, and `customer`) without conflicting over a single massive flat repository.
* **Enforced architectural boundaries:** Circular couplings are prevented at the build boundary, preserving clean system design across decades of future maintenance.

---

## Solution 6: Scaling Heap-Allocated Immutable ASTs Across 14,000 Files

Because type propagation requires collecting all 14,000+ parsed programs before SEMA can start, the transpiler must hold all those ASTs, per-program symbol tables, and call registries in RAM at the same time.

When heap demand pushed past 2 GB, our first instinct was to question two foundational AST design choices we made in [Part 2](/en/blog/inside_a_transpiler_multi_pass_ast_rewriting_sema_and_fact_promotion/): storing nodes as **heap-allocated Java records** instead of compact flat arrays, and keeping every tree **strictly immutable** instead of mutating nodes in place.

Before rewriting the core AST model, we evaluated both trade-offs and profiled what was actually occupying tenured heap.

### Why Heap-Allocated Nodes Instead of a Cache-Aligned AST?

In systems compilers (like C++, Rust, or Zig toolchains), engineers often use **Data-Oriented Design (DoD)**. Instead of allocating object graphs on the heap, those compilers pack AST nodes into flat memory arrays, arenas, or index pools to improve CPU cache locality and avoid pointer chasing.

When memory pressure showed up across 14,000 files, an obvious question was whether plain heap-allocated Java records were the wrong representation.

<div class="my-8 p-6 bg-gradient-to-br from-amber-50/60 via-white to-white border border-amber-200/80 rounded-2xl font-sans shadow-xs">
  <div class="flex items-center gap-3 mb-3">
    <div class="w-8 h-8 rounded-lg bg-amber-100 flex items-center justify-center text-amber-700 font-bold text-sm">!</div>
    <span class="text-xs font-bold tracking-wider text-amber-900 uppercase">Avoiding Accidental Complexity</span>
  </div>
  <p class="text-[14.5px] text-zinc-700 leading-relaxed mb-0">
    Flat arena buffers add a lot of code complexity because every child reference becomes an integer offset in a pre-allocated pool. When you are already reverse-engineering an undocumented language across 14,000 production files, adding, lifting, or swapping subtrees across 50 rewrite passes with buffer offset math adds unnecessary mental overhead. <strong>Developer speed, flexible models, and compile-time type safety mattered far more than CPU cache layout.</strong> With ordinary heap records, our transpiler already processes all 14,000 files end-to-end in 75 to 80 seconds.
  </p>
</div>

### Why an Immutable AST? The Architecture of Tree Safety

A fundamental principle of our transpiler is that **every AST node is strictly immutable**.

Once a `Statement.If` or `Statement.Assignment` is created by a parser or a rewrite pass, its properties, conditions, and child statement lists can never be mutated. If a pass needs to modify an `IF` statement, it constructs a new `Statement.If` node with the updated fields.

Why take on the discipline of immutability in an AST that undergoes 50 transformation passes?

<div class="my-8 max-w-xl mx-auto space-y-2 font-sans">
  <div class="p-4 bg-white border border-zinc-200/90 rounded-xl shadow-xs">
    <div class="flex items-center justify-between mb-1">
      <span class="font-mono text-xs font-bold text-zinc-700 bg-zinc-100 px-2 py-0.5 rounded border border-zinc-200">Input AST</span>
      <span class="text-[11px] font-mono text-zinc-400 uppercase tracking-wider">Starting Point</span>
    </div>
    <div class="text-sm font-semibold text-zinc-800">Initial Parsed Syntax Tree</div>
    <div class="text-xs text-zinc-500 mt-0.5">Raw output from parser; unmodified statement list.</div>
  </div>
  <div class="flex flex-col items-center">
    <div class="w-0.5 h-4 bg-zinc-300"></div>
    <div class="px-3 py-1 bg-white border border-indigo-200 rounded-full text-xs font-medium text-indigo-700 shadow-xs flex items-center gap-1.5 -my-1 z-10">
      <svg class="w-3.5 h-3.5 text-indigo-500" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" d="M19 14l-7 7m0 0l-7-7m7 7V3"></path></svg>
      <span>Pass 1: MissingProgramCallRewriter</span>
    </div>
    <div class="w-0.5 h-4 bg-indigo-300"></div>
  </div>
  <div class="p-4 bg-white border border-indigo-200/80 rounded-xl shadow-xs relative">
    <div class="flex items-center justify-between mb-1">
      <span class="font-mono text-xs font-bold text-indigo-700 bg-indigo-50 px-2 py-0.5 rounded border border-indigo-100">Intermediate AST</span>
      <span class="text-[11px] font-bold px-2 py-0.5 rounded-full bg-emerald-100 text-emerald-800">Deterministic Snapshot</span>
    </div>
    <div class="text-sm font-semibold text-zinc-900">Clean Intermediate State</div>
    <div class="text-xs text-zinc-600 mt-0.5">Pure immutable state; ready for unit test inspection or pass verification.</div>
  </div>
  <div class="flex flex-col items-center">
    <div class="w-0.5 h-4 bg-indigo-300"></div>
    <div class="px-3 py-1 bg-white border border-purple-200 rounded-full text-xs font-medium text-purple-700 shadow-xs flex items-center gap-1.5 -my-1 z-10">
      <svg class="w-3.5 h-3.5 text-purple-500" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" d="M19 14l-7 7m0 0l-7-7m7 7V3"></path></svg>
      <span>Pass 2: NonDimEquateRewriter</span>
    </div>
    <div class="w-0.5 h-4 bg-purple-300"></div>
  </div>
  <div class="p-4 bg-white border border-emerald-200/80 rounded-xl shadow-xs">
    <div class="flex items-center justify-between mb-1">
      <span class="font-mono text-xs font-bold text-emerald-700 bg-emerald-50 px-2 py-0.5 rounded border border-emerald-100">Transformed AST</span>
      <span class="text-[11px] font-mono text-emerald-600 uppercase tracking-wider">Pass Output</span>
    </div>
    <div class="text-sm font-semibold text-zinc-900">Canonical Subtree Replacement</div>
    <div class="text-xs text-zinc-600 mt-0.5">New root produced with modified nodes; unmodified subtrees retain exact heap references.</div>
  </div>
</div>

* **Preventing Tree Corruption and Traversal Bugs:** In a mutable AST, modifying a `List<Statement>` while looping over it with `for-each` throws `ConcurrentModificationException`, and removing index `2` in an index loop skips index `3`. Likewise, if a mutable pass crashes on line 201 of a 500-line program, statements 1 to 200 are left half-mutated. With immutable nodes, each pass produces a fresh output tree and leaves the input intact.
* **Deterministic Testing and Snapshotting:** Every pass behaves as a pure transformation (`UnibasicProgram rewritten = pass.visit(program);`). Unit tests construct an input AST, invoke a rewriter, and assert on the output, and snapshots before and after any pass let us diff exact changes at any stage.

### The Immutable Copy Trade-Off: Measure Before Optimizing

Because every AST node is strictly immutable, passes construct updated lists and nodes instead of mutating trees in place:

```java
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
}
```

Notice that `visit(Statement.If)` builds a new `Statement.If` node and new body lists even when nothing inside `thenBody` or `elseBody` changed in that pass.

We tested whether skipping allocation on unchanged blocks (checking identity and returning the original node) was worth adding across the visitors. Across SEMA's 34 passes on all 14,000 production files, **skipping unchanged rewrites saved only about 150 MB of heap memory across the whole run**. Adding identity checks and dirty flags to every visitor would have bloated the code for very little gain.

Real heap profiles told a different story: while generational GC cleans up short-lived rewrite copies quickly in the young generation, long-lived duplicated objects in tenured space were the real problem.

We fixed the actual heap hogs across three targeted changes without changing the immutable AST model:

### 1. AST Node Interning Across Files (`EquateInterner`)
In UniBasic, programs pull in `$INCLUDE` headers full of constants and aliases declared with `EQU` or `EQUATE`:

<div class="my-6 space-y-3 font-sans">
  <div class="p-4 rounded-xl border border-indigo-200/80 bg-gradient-to-br from-indigo-50/50 via-white to-white shadow-xs">
    <div class="flex items-center justify-between mb-2">
      <span class="text-xs font-mono font-bold uppercase tracking-wider text-indigo-700 bg-indigo-100/70 px-2 py-0.5 rounded border border-indigo-200">Shared Header File</span>
      <span class="text-xs font-mono text-zinc-500 font-semibold">INCLUDE/COMMON.CONSTANTS</span>
    </div>
    <div class="bg-zinc-900 text-zinc-100 p-3 rounded-lg font-mono text-xs leading-relaxed overflow-x-auto">
      <div><span class="text-purple-400 font-semibold">EQUATE</span> <span class="text-sky-300">TRUE</span> <span class="text-purple-400">TO</span> <span class="text-emerald-400">1</span></div>
      <div><span class="text-purple-400 font-semibold">EQUATE</span> <span class="text-sky-300">FALSE</span> <span class="text-purple-400">TO</span> <span class="text-emerald-400">0</span></div>
      <div><span class="text-purple-400 font-semibold">EQUATE</span> <span class="text-sky-300">STATUS.ACTIVE</span> <span class="text-purple-400">TO</span> <span class="text-amber-300">"A"</span></div>
      <div><span class="text-purple-400 font-semibold">EQUATE</span> <span class="text-sky-300">MAX.RECORDS</span> <span class="text-purple-400">TO</span> <span class="text-emerald-400">500</span></div>
    </div>
  </div>
  <div class="grid grid-cols-1 md:grid-cols-2 gap-3">
    <div class="p-4 rounded-xl border border-blue-200/80 bg-white shadow-xs">
      <div class="flex items-center justify-between mb-2">
        <span class="text-xs font-mono font-bold text-blue-700 bg-blue-50 px-2 py-0.5 rounded border border-blue-100">Program A</span>
        <span class="text-xs font-mono text-zinc-500">PROGRAM.A</span>
      </div>
      <div class="bg-zinc-900 text-zinc-100 p-3 rounded-lg font-mono text-xs overflow-x-auto">
        <div><span class="text-amber-400 font-semibold">$INCLUDE</span> <span class="text-sky-300">INCLUDE</span> <span class="text-emerald-300">COMMON.CONSTANTS</span></div>
        <div class="text-zinc-500 text-[11px] mt-1">// Inlines all 4 equates into Program A AST</div>
      </div>
    </div>
    <div class="p-4 rounded-xl border border-teal-200/80 bg-white shadow-xs">
      <div class="flex items-center justify-between mb-2">
        <span class="text-xs font-mono font-bold text-teal-700 bg-teal-50 px-2 py-0.5 rounded border border-teal-100">Program B</span>
        <span class="text-xs font-mono text-zinc-500">PROGRAM.B</span>
      </div>
      <div class="bg-zinc-900 text-zinc-100 p-3 rounded-lg font-mono text-xs overflow-x-auto">
        <div><span class="text-amber-400 font-semibold">$INCLUDE</span> <span class="text-sky-300">INCLUDE</span> <span class="text-emerald-300">COMMON.CONSTANTS</span></div>
        <div class="text-zinc-500 text-[11px] mt-1">// Inlines identical 4 equates into Program B AST</div>
      </div>
    </div>
  </div>
</div>

Without interning, every single program that parses this shared include file allocates its own separate copies of those `Statement.Equate` nodes. When 5,000 programs inline a header defining 100 equates, parsing produces 500,000 individual `Statement.Equate` record instances.

Because our AST nodes are immutable, sharing instances across different program trees is completely safe. We added `EquateInterner` to deduplicate these nodes:

```java
public final class EquateInterner {

    public static final EquateInterner INSTANCE = new EquateInterner();
    private final Map<Statement.Equate, Statement.Equate> equates = new HashMap<>();

    public Statement.Equate intern(Statement.Equate equate) {
        return equates.computeIfAbsent(equate, canonical -> canonical);
    }
}
```

Java records give us value-based `equals()` and `hashCode()` out of the box, so `equates.computeIfAbsent()` returns one shared canonical instance and lets duplicate copies be collected immediately. Across the repository, this collapsed millions of duplicate equate nodes into a small shared set.

### 2. JVM String Deduplication via Gradle Configuration
In business applications like this, variable names, attribute tags, and string literals repeat across thousands of files.

Calling `String.intern()` manually on every parser token adds clutter and risks filling up the native JVM string table. Instead, we turned on JVM-level string deduplication directly in our Gradle build configuration:

```groovy
application {
    mainClass = 'com.unibasictojava.transpiler.shell.TranspilerCli'
    applicationName = 'transpiler'
    // String deduplication lets G1 share the underlying character arrays of equal strings:
    // inlined includes repeat the same names and literals across every program.
    applicationDefaultJvmArgs = [
        '-XX:MaxRAMPercentage=75',
        '-XX:+UseStringDeduplication'
    ]
}
```

With G1 garbage collection, `-XX:+UseStringDeduplication` scans in the background during GC pauses, spots separate `String` objects with identical characters, and points their internal `byte[]` arrays to a single shared copy.

### 3. Releasing Inlined Source Text as Files Are Parsed (`TranspileableSources`)
Because `SourceDiscovery` resolves `$INCLUDE` directives upfront, its output holds the expanded source text for all 14,000+ files at once.

If the parsing loop kept that entire map intact while building 14,000 ASTs, **all raw inlined source text and all 14,000 ASTs would stay in RAM at the same time**. Instead, `TranspileableSources` wraps that map in a one-shot `Iterator` whose `next()` deletes each entry as soon as it hands the file to the parser:

```java
public final class TranspileableSources implements Iterator<SourceFile> {

    // File path -> full inlined UniBasic source text not yet handed to the parser
    private final Map<Path, String> remaining;

    @Override
    public boolean hasNext() {
        return !remaining.isEmpty();
    }

    @Override
    public SourceFile next() {
        Iterator<Map.Entry<Path, String>> files = remaining.entrySet().iterator();
        Map.Entry<Path, String> next = files.next();
        files.remove(); // Drop from the backing map as soon as this file is handed to the parser
        return new SourceFile(next.getKey(), next.getValue());
    }
}
```

The pipeline consumes `TranspileableSources` one file at a time:

```java
// Note: Code trimmed for brevity
while (sources.hasNext()) {
    SourceFile sourceFile = sources.next(); // Removed from TranspileableSources.remaining
    UnibasicProgram program = parse(sourceFile);
    parsed.add(new UnibasicProgramFile(sourceFile.path(), program));
    // sourceFile leaves scope here, so GC can collect its inlined source text right away
}
```

As each file finishes parsing into an AST, nothing retains a reference to its inlined text, letting GC reclaim that memory incrementally before SEMA even begins.

With these three changes in place, full-repository transpilation across all 14,000+ files runs comfortably under a **2 GB max heap**, without giving up heap-allocated Java records or AST immutability.

---

## Summary: Handling Enterprise Scale

<div class="not-prose my-8 rounded-2xl border border-zinc-200 bg-zinc-50/70 p-4 sm:p-5 font-sans shadow-xs space-y-2.5">
  <div class="flex items-center justify-between px-1 pb-1 text-[11px] font-mono font-bold uppercase tracking-wider text-zinc-500">
    <span>Pipeline Stage &amp; Enterprise Hurdle</span>
    <span class="hidden sm:inline">Architectural Mechanism</span>
  </div>
  <div class="rounded-xl border border-sky-200/80 bg-white p-4 grid grid-cols-1 md:grid-cols-12 gap-3 items-center">
    <div class="md:col-span-5">
      <div class="inline-flex items-center gap-1.5 text-[10px] font-mono font-bold uppercase tracking-wider text-sky-700 bg-sky-50 px-2 py-0.5 rounded border border-sky-200/70 mb-1.5">Stage 1 · Source Discovery</div>
      <div class="font-bold text-sm text-zinc-900">Extensionless Filesystems</div>
      <div class="text-xs text-zinc-500 mt-0.5">Non-code files like <code class="font-mono text-[11px] bg-zinc-100 px-1 rounded">__NOMAKE__</code> lack extensions and crash blind lexing.</div>
    </div>
    <div class="hidden md:flex md:col-span-1 justify-center text-sky-400">
      <svg class="w-4 h-4" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" d="M13 7l5 5m0 0l-5 5m5-5H6"></path></svg>
    </div>
    <div class="md:col-span-6 rounded-lg bg-sky-50/50 border border-sky-100 px-3.5 py-2.5 text-xs text-zinc-700 leading-relaxed">
      <code class="font-mono font-semibold text-sky-900">ExclusionSet</code> glob matching + single-pass <code class="font-mono font-semibold text-sky-900">IncludeInliner</code>
    </div>
  </div>
  <div class="rounded-xl border border-purple-200/80 bg-white p-4 grid grid-cols-1 md:grid-cols-12 gap-3 items-center">
    <div class="md:col-span-5">
      <div class="inline-flex items-center gap-1.5 text-[10px] font-mono font-bold uppercase tracking-wider text-purple-700 bg-purple-50 px-2 py-0.5 rounded border border-purple-200/70 mb-1.5">Stages 4 &amp; 5 · SEMA &amp; Transformer</div>
      <div class="font-bold text-sm text-zinc-900">Broken Code Graphs</div>
      <div class="text-xs text-zinc-500 mt-0.5">Ghost calls to long-deleted programs break Java compilation downstream.</div>
    </div>
    <div class="hidden md:flex md:col-span-1 justify-center text-purple-400">
      <svg class="w-4 h-4" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" d="M13 7l5 5m0 0l-5 5m5-5H6"></path></svg>
    </div>
    <div class="md:col-span-6 rounded-lg bg-purple-50/50 border border-purple-100 px-3.5 py-2.5 text-xs text-zinc-700 leading-relaxed">
      <code class="font-mono font-semibold text-purple-900">MissingProgramCallRewriter</code> + <code class="font-mono font-semibold text-purple-900">DroppedCallTransformer</code> to in-place comments
    </div>
  </div>
  <div class="rounded-xl border border-amber-200/80 bg-white p-4 grid grid-cols-1 md:grid-cols-12 gap-3 items-center">
    <div class="md:col-span-5">
      <div class="inline-flex items-center gap-1.5 text-[10px] font-mono font-bold uppercase tracking-wider text-amber-700 bg-amber-50 px-2 py-0.5 rounded border border-amber-200/70 mb-1.5">Stage 5 · The Transformer</div>
      <div class="font-bold text-sm text-zinc-900">Short Legacy Naming</div>
      <div class="text-xs text-zinc-500 mt-0.5">1980s 8-character uppercase abbreviations produce unreadable Java names.</div>
    </div>
    <div class="hidden md:flex md:col-span-1 justify-center text-amber-400">
      <svg class="w-4 h-4" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" d="M13 7l5 5m0 0l-5 5m5-5H6"></path></svg>
    </div>
    <div class="md:col-span-6 rounded-lg bg-amber-50/50 border border-amber-100 px-3.5 py-2.5 text-xs text-zinc-700 leading-relaxed">
      <code class="font-mono font-semibold text-amber-900">DomainRegistry</code> + recursive <code class="font-mono font-semibold text-amber-900">VariableNameTransformerRule</code>
    </div>
  </div>
  <div class="rounded-xl border border-emerald-200/80 bg-white p-4 grid grid-cols-1 md:grid-cols-12 gap-3 items-center">
    <div class="md:col-span-5">
      <div class="inline-flex items-center gap-1.5 text-[10px] font-mono font-bold uppercase tracking-wider text-emerald-700 bg-emerald-50 px-2 py-0.5 rounded border border-emerald-200/70 mb-1.5">Stage 6 · Fact Promotion</div>
      <div class="font-bold text-sm text-zinc-900">JVM (method) 64 KB Bytecode Limit</div>
      <div class="text-xs text-zinc-500 mt-0.5">Seven 8,000+ line routines without labels exceed the JVM method bytecode ceiling.</div>
    </div>
    <div class="hidden md:flex md:col-span-1 justify-center text-emerald-400">
      <svg class="w-4 h-4" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" d="M13 7l5 5m0 0l-5 5m5-5H6"></path></svg>
    </div>
    <div class="md:col-span-6 rounded-lg bg-emerald-50/50 border border-emerald-100 px-3.5 py-2.5 text-xs text-zinc-700 leading-relaxed">
      <code class="font-mono font-semibold text-emerald-900">LongProgramSet</code> + Target AST <code class="font-mono font-semibold text-emerald-900">LongClassSplitter</code> + <code class="font-mono font-semibold text-emerald-900">FieldCollector</code>
    </div>
  </div>
  <div class="rounded-xl border border-indigo-200/80 bg-white p-4 grid grid-cols-1 md:grid-cols-12 gap-3 items-center">
    <div class="md:col-span-5">
      <div class="inline-flex items-center gap-1.5 text-[10px] font-mono font-bold uppercase tracking-wider text-indigo-700 bg-indigo-50 px-2 py-0.5 rounded border border-indigo-200/70 mb-1.5">Stage 7 &amp; Shell Tooling</div>
      <div class="font-bold text-sm text-zinc-900">Flat Monolithic Package</div>
      <div class="text-xs text-zinc-500 mt-0.5">Putting 14,000 files into one package breaks incremental builds and team ownership.</div>
    </div>
    <div class="hidden md:flex md:col-span-1 justify-center text-indigo-400">
      <svg class="w-4 h-4" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" d="M13 7l5 5m0 0l-5 5m5-5H6"></path></svg>
    </div>
    <div class="md:col-span-6 rounded-lg bg-indigo-50/50 border border-indigo-100 px-3.5 py-2.5 text-xs text-zinc-700 leading-relaxed">
      <code class="font-mono font-semibold text-indigo-900">ModuleLayout</code> packaging + <code class="font-mono font-semibold text-indigo-900">shell</code> module with <code class="font-mono font-semibold text-indigo-900">assemble</code>
    </div>
  </div>
  <div class="rounded-xl border border-rose-200/80 bg-white p-4 grid grid-cols-1 md:grid-cols-12 gap-3 items-center">
    <div class="md:col-span-5">
      <div class="inline-flex items-center gap-1.5 text-[10px] font-mono font-bold uppercase tracking-wider text-rose-700 bg-rose-50 px-2 py-0.5 rounded border border-rose-200/70 mb-1.5">Stages 1, 2 &amp; 4 · Memory</div>
      <div class="font-bold text-sm text-zinc-900">Whole-Repo Heap Pressure</div>
      <div class="text-xs text-zinc-500 mt-0.5">14,000 immutable ASTs, duplicated includes, and strings push heap over 2 GB.</div>
    </div>
    <div class="hidden md:flex md:col-span-1 justify-center text-rose-400">
      <svg class="w-4 h-4" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" d="M13 7l5 5m0 0l-5 5m5-5H6"></path></svg>
    </div>
    <div class="md:col-span-6 rounded-lg bg-rose-50/50 border border-rose-100 px-3.5 py-2.5 text-xs text-zinc-700 leading-relaxed">
      <code class="font-mono font-semibold text-rose-900">EquateInterner</code> + <code class="font-mono font-semibold text-rose-900">TranspileableSources</code> + <code class="font-mono font-semibold text-rose-900">-XX:+UseStringDeduplication</code>
    </div>
  </div>
</div>

---

## Frequently Asked Questions

### 1. Was the generated Java code clean and idiomatic?

No, not like hand-written object-oriented Java. Transpiling 30 years of procedural code does not automatically produce textbook domain services. When source programs rely on flat routines, dynamic variables, multi-value delimiters, and shared global memory, preserving exact behavior matters more than cosmetic style.

Instead, we built **hooks** that make the generated code readable, navigable, and maintainable:

* **`DomainRegistry` (`domain-registry.json`):** Maps short 8-character filenames (`ACCT.BAL`) and parameters (`P1`, `STAT.CD`) to descriptive classes, packages, Gradle modules, methods, and domain-meaningful identifiers (`AccountBalanceCalculator.newInstance().calculateBalance(accountNumber, balanceAmount, statusCode)`).
* **`MechanicalCaseStrategy`:** Converts unmapped dotted identifiers into camelCase while keeping standard runtime function names intact.
* **Structured Module Boundaries (`ModuleLayout` & `assemble`):** Organizes over 14,000 generated files into domain-owned Gradle subprojects instead of dumping them into one flat package.
* **Auditability Over Magic:** Obsolete `CALL`s and excluded legacy files are recorded inline through `MissingProgramCallRewriter` and `ExclusionSet` instead of hidden behind silent workarounds.

The output reflects its procedural roots, yet it is clean enough for engineers to read, debug, and refactor step by step inside a modern IDE.

### 2. How were the transpiler and the generated codebase tested?

Testing happened at two levels: automated checks inside the transpiler itself, and system-level testing of the transpiled application.

* **Automated Unit & Integration Suites (Inside the Transpiler):**
  Every stage in the pipeline has unit tests covering lexing tokens, Pratt parselets, SEMA micro-rewriters, `TransformerRule` chains, Fact Promotion passes, and emitter templates. We also run fixture-driven integration suites (`CallIntegrationTest`, `DimArrayIntegrationTest`, `GoSubIntegrationTest`, `CommonIntegrationTest`) that push complete UniBasic programs through the pipeline and check the exact emitted Java, plus value-semantics test programs executed against the target runtime to verify arithmetic precision, substring indexing, and dynamic array behavior.
* **System Integration & End-to-End Verification (Transpiled Code):**
  A 30-year-old codebase rarely comes with its own unit tests. Once `compile` and `assemble` pass across all 14,000+ classes, the generated modules run inside the target Java runtime environment. Real business workflows are verified through **end-to-end manual testing** alongside **existing automated end-to-end API test suites** exercising exposed endpoints, plus targeted side-by-side comparisons against the legacy UniBasic engine.

### 3. What types of issues were discovered, and how did you hunt for silent logical bugs?

Migration defects fell into three clear categories, ordered from easiest to hardest to detect:

1. **Transpilation Failures (Easy to Detect):** Files where the lexer or parser fails outright due to undocumented syntax dialects or unexpected build artifacts (like `__NOMAKE__`). These fail immediately and loudly with parser trace diagnostics pointing to the exact line and rule.
2. **Java Compilation Errors (Easy to Detect):** Programs that transpile completely, only for the Java compiler (`javac`) to reject the generated code: missing subroutine classes, two variables like `SLOT.1` and `SLOT1` collapsing into the same camelCase identifier `slot1`, lexical scoping bugs inside blocks, or 8,000-line monoliths triggering `Code too large`. Build verification reports every error mechanically.
3. **Silent Logical Bugs (Hardest to Detect):** Code that transpiles without error and compiles cleanly, yet subtly diverges in runtime behavior from the original UniBasic.

To systematically uncover silent logical bugs at 14,000-file scale before end-to-end testing, we defined concrete **semantic hazard areas** (constructs where UniBasic and Java semantics can silently diverge, such as values kept across calls, arrays re-dimensioned inside subroutines, synthesized variable resets, positional `COMMON` bindings, or statement clauses) and used **Claude** to scan candidates across the generated Java alongside the original UniBasic source.

For example, consider **repeated `DIM` declarations clearing arrays**: in UniBasic, re-executing `DIM ARR(n)` inside a `GOSUB` label preserves any existing elements stored in the array. Naively emitting `this.arr = new UnibasicValue[n];` erased all previously stored elements on subsequent visits, silently breaking downstream lookups while compiling cleanly. Once flagged by our hazard scan, we fixed the root cause in the Transformer by transforming `DIM` declarations into `UnibasicArrayRuntime.createOrResizeOneDimensional` and `createOrResizeTwoDimensional`, ensuring existing elements survive whenever an array is re-dimensioned.

### 4. Does this architecture only apply to UniBasic to Java, or does it generalize to migrations like COBOL to Java?

This blueprint is not specific to UniBasic. Almost every enterprise legacy migration (especially **COBOL to Java**, RPG to Java, or PL/SQL to Java) runs into the exact same structural problems:

* **Textual Inclusion Before Parsing:** UniBasic `$INCLUDE` fragments mirror COBOL `COPY` books (`COPYBOOK`s): files cannot be understood in isolation until shared declarations are inlined into each compilation unit.
* **Unstructured Jumps and Fall-Through Execution:** UniBasic `GOTO`, `GOSUB`, and falling from one label into the next closely resemble COBOL `GO TO` and `PERFORM` sections that fall through `PROCEDURE DIVISION` paragraphs.
* **Positional Shared Memory and Pass-by-Reference State:** Global `COMMON` blocks and pass-by-reference subroutine arguments map directly to COBOL `LINKAGE SECTION` records, fixed-layout data blocks, and `CALL ... USING BY REFERENCE`.
* **Target JVM Ceilings and Short Identifiers:** Large legacy batch programs exceed the JVM 64 KB method bytecode limit regardless of source syntax, and 1980s short variable names require a translation mapping like `DomainRegistry`.

Because our pipeline strictly separates **Source AST** analysis (SEMA) from **Target AST** adaptation (Fact Promotion) and keeps generated code coupled only to a clean target runtime library, swapping the front end (Discovery, Lexer, Parser, and SEMA) allows the same architecture, Fact Promotion passes, multi-module `shell` packaging, and semantic hazard scans to drive migrations like **COBOL to Java**.

---

## By the Numbers

<div class="not-prose my-6 rounded-2xl border border-zinc-200 bg-zinc-50/70 p-5 sm:p-6 font-sans shadow-xs">
  <div class="text-xs font-mono font-bold uppercase tracking-wider text-zinc-500 mb-4">Enterprise Transpilation Snapshot</div>
  <div class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3.5">
    <div class="rounded-xl border border-zinc-200/80 bg-white p-4">
      <div class="text-2xl font-mono font-bold text-zinc-900">14,000+</div>
      <div class="text-xs font-semibold text-zinc-800 mt-1">Legacy UniBasic Files</div>
      <div class="text-xs text-zinc-500 mt-0.5 leading-relaxed">Extensionless repository parsed, analyzed, and packaged into Gradle modules.</div>
    </div>
    <div class="rounded-xl border border-zinc-200/80 bg-white p-4">
      <div class="text-2xl font-mono font-bold text-indigo-700">75–80s</div>
      <div class="text-xs font-semibold text-zinc-800 mt-1">Full-Repository Transpilation Time</div>
      <div class="text-xs text-zinc-500 mt-0.5 leading-relaxed">End-to-end immutable multi-pass run across the whole codebase.</div>
    </div>
    <div class="rounded-xl border border-zinc-200/80 bg-white p-4">
      <div class="text-2xl font-mono font-bold text-purple-700">50 Passes</div>
      <div class="text-xs font-semibold text-zinc-800 mt-1">Multi-Pass AST Rewriting</div>
      <div class="text-xs text-zinc-500 mt-0.5 leading-relaxed">34 SEMA Source AST passes (20 non-GOTO + 14 for <code class="font-mono text-[11px] bg-zinc-100 px-1 rounded">GOTO</code>s) + 16 Fact Promotion Target AST passes (at the time of writing this series).</div>
    </div>
    <div class="rounded-xl border border-zinc-200/80 bg-white p-4">
      <div class="text-2xl font-mono font-bold text-emerald-700">~3,300 → 0</div>
      <div class="text-xs font-semibold text-zinc-800 mt-1">Raw <code class="font-mono text-[11px] bg-zinc-100 px-1 rounded">GOTO</code>s Eliminated</div>
      <div class="text-xs text-zinc-500 mt-0.5 leading-relaxed">Across 130,000+ labels, rewritten before Stage 5 into structured Java control flow.</div>
    </div>
    <div class="rounded-xl border border-zinc-200/80 bg-white p-4 sm:col-span-2 lg:col-span-2">
      <div class="text-2xl font-mono font-bold text-amber-700">7 Monoliths &lt; 64 KB</div>
      <div class="text-xs font-semibold text-zinc-800 mt-1">JVM (method) Bytecode Limit Partitioning</div>
      <div class="text-xs text-zinc-500 mt-0.5 leading-relaxed">8,000+ line label-less routines automatically sliced into <code class="font-mono text-[11px] bg-zinc-100 px-1 rounded">&lt; 23 KB</code> chained methods so every generated class passes <code class="font-mono text-[11px] bg-zinc-100 px-1 rounded">javac</code>.</div>
    </div>
  </div>
</div>

---

## When *Not* to Build a Deterministic Transpiler

Before reaching the epilogue, one honest architectural caveat is worth stating: **you should not build a two-AST, 50-pass deterministic transpiler for every migration**. Building a full lexer, empirical grammar, target runtime, stub generator, and control-flow restructuring engine carries heavy upfront engineering cost. That investment paid off here because we faced over **14,000 legacy files**, no public formal grammar, and a hard requirement for reproducible, byte-identical output with strict runtime parity, where a pure LLM rewrite or ad-hoc regex script would drift silently across millions of lines. If you are migrating 150 well-isolated scripts, retiring functionality outright, or intentionally redesigning a product from scratch around new domain models, an AI-assisted rewrite backed by strong behavioral tests, or simply retiring the code, is usually far faster and cheaper than building a compiler.

---

## Series Epilogue

This concludes our seven-part journey into building an industrial-grade transpiler:

1. **[Transpiler Architecture](/en/blog/inside_a_transpiler_architecture/):** The seven-stage pipeline converting legacy MultiValue UniBasic to idiomatic Java 17.
2. **[Multi-Pass AST Rewriting: SEMA and Fact Promotion](/en/blog/inside_a_transpiler_multi_pass_ast_rewriting_sema_and_fact_promotion/):** Traversing and reshaping syntax trees across language boundaries using immutable trees, SEMA, and Fact Promotion.
3. **[Handling the Unhandleable: Eliminating GOTOs](/en/blog/inside_a_transpiler_eliminating_gotos/):** Converting unstructured procedural jump patterns into structured loops, continues, labelled breaks, calls, and isolated state machines.
4. **[Foundations of an Industrial Transpiler](/en/blog/inside_a_transpiler_foundations/):** Engineering discipline, dumb emitters, and decoupled target runtimes.
5. **[The Target Runtime for Transpiled Code](/en/blog/inside_a_transpiler_target_runtime/):** Emulating dynamic string-number duality, pass-by-reference cells, and candidate decoupling.
6. **[Observability in Transpilers: Parser Tracing](/en/blog/inside_a_transpiler_parser_tracing/):** Turning parser debugging into a deterministic science with span-based tracing.
7. **[Transpiling at Enterprise Scale](/en/blog/inside_a_transpiler_enterprise_scale/):** Absorbing messy filesystems, ghost dependencies, JVM bytecode limits, and domain preservation across 14,000 files.

Modernizing millions of lines of legacy enterprise software with a transpiler is hard engineering work. When your pipeline keeps strict stage boundaries, treats syntax trees as immutable records, and isolates language rules, **every legacy problem has a clean fix**.
