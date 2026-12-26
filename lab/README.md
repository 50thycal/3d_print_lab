# Lab

`node lab/run.mjs <case> [out folder]` runs one request from `cases.mjs` through the real background job, the real CAD compiler and the real picture check, without Vercel or an AI account.
Each AI turn is written to `<out>/<n>.prompt.json` and the run waits for `<out>/<n>.answer.json`. Anything can answer: a person, a script or another model.
Set `PRINTLAB_PYTHON` to a Python with `cadquery==2.7.0`. Set `PRINTLAB_ROOT` to another checkout to compare versions.

`node lab/open.mjs <checkout> [pictures folder]` times what opening a project feels like at phone size: from the tap to the first change on screen, and to the model. Build that checkout with `npx vite build` first, and run it for two checkouts to compare them.
