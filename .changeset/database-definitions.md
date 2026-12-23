---
"@chkit/core": patch
"chkit": patch
---

Use `database()` to declare an empty database or specify its engine in TypeScript. Schema objects accept a database reference anywhere they take a database name, and removing a declaration warns without dropping the database.
