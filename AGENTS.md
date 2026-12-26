# Notes for agents working on PrintLab

## Where test models go

The owner checks work in the live app's library, not on preview deployments. His words: "just always have those test in the live version so I can check it out".

- Put every test model you want him to see in the **live** library, in the folder **Claude testing**, one project per model with a plain name.
- Preview deployments keep a separate library and need their own sign-in in each browser, so a model that exists only there is one he has not seen. Copy it across with **Library > Import backup** and open it on the live site before you report it.
- Give a copied project a new id. Never overwrite, move or delete his own projects.
- This covers where models are shown. Releasing code to production still needs his go-ahead for that change.

## Before you change the builder

- `docs/build-loop-log.md` has what was tried, measured and left open.
- `npm test` runs the unit tests, `e2e/shapes.mjs` builds the shape set with real CadQuery, and `npm run test:e2e` runs the full flow.
- Look at rendered pictures of a model, not only at whether it built.
