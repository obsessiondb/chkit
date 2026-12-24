---
"@chkit/core": patch
"chkit": patch
---

Set `createMode: 'strict'` to fail on a name collision or use `'orReplace'` on ordinary views to create and update them in one statement. The TypeScript CLI checks the live target before replacing a view.
