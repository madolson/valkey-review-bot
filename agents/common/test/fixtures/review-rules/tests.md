---
applyTo:
  - "tests/**"
  - "src/unit/**"
---

## Tests that cannot fail

For each test the PR adds or changes, name one break of the code it checks that the test would catch. A break is a change that makes that code return a wrong result or leave wrong state without crashing.

- A test that passes for every such break is blocking. For example: no assert after the action, or an assert that cannot fail.
- A test that catches some breaks but misses one worth catching is minor. Name the break it misses.
