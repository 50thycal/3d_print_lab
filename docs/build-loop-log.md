# Build loop: goals and cycle log

## What success looks like for the person asking

1. **I ask once.** PrintLab keeps correcting its own work. I never have to read a CAD error and tell it what to do.
2. **I get what I asked for.** Every item I named is in the model, in the right place. Something checks the finished shape against my request, not only that the solid is valid.
3. **Curves, arches and drawings work.** Cups, arches, rounded corners, bent tubes, icons and line art build the first time they are described correctly.
4. **One bad detail never costs me the model.** If something cannot be built, I still get the rest, and I am told in plain words what is missing.
5. **It knows when to stop.** It stops when it is right, or when it has stopped getting better, and says which.
6. **I can see it working from my phone.** One line of status, with the detail behind a tap.

How each is measured: a fixed set of requests and designs in `lab/`, compiled by the real CAD kernel, rendered to pictures that are looked at, and the phone screen driven in a real browser.

## Baseline (main at 7706f2b)

- One build and one repair, then stop. A model timeout uses up the build.
- The compiler stops at the first bad operation, so a repair only ever hears about one problem.
- No operation can describe an arc, an outline, a turned profile or line art. Everything curved is a round tube bent through a spline.
- The reported failure, "Left coffee cup outline (sweep) did not change the solid. Move the cut into existing material.", reproduces in two ways: when the outline really floats above the face, and when a closed outline with square corners sits exactly where it should. In the second case the message is wrong: the kernel failed, and moving the cut can never fix it.
- Nothing compares the finished shape with the request.
