# Changing uploaded 3D files: log

## What success looks like

1. I open a file from my phone and see it with its size.
2. I say what to change, and only that changes.
3. PrintLab checks the change against what I asked, and says so when it could not do it.
4. I download something a slicer takes without repairs.

## What people download

STL and 3MF are nearly everything on the model sites, then OBJ and STEP. The first three are surfaces made of triangles: no holes, edges or sketches are stored, so nothing can be edited as a "feature". STEP is a real solid. PrintLab could open none of them.

## How it works, and what was ruled out

- **Rebuild the model with CAD operations from pictures:** ruled out. It never comes back the same, which is the opposite of "keep the rest".
- **Turn triangles into a CAD solid:** ruled out. A 225,000 triangle boat becomes 225,000 faces, and one cut takes minutes or fails.
- **Chosen:** CadQuery still makes each new shape, and Manifold joins it to or cuts it from the file's own triangles. Surfaces nobody touched keep their exact points. A STEP file gets the same change done a second time as an exact solid. That STEP is offered only when its volume agrees within 1%.
- The AI cannot know a shape it did not design, so before every turn it gets a ruled picture from six sides and a list of measured faces, holes and heights.
- After the change, new surfaces are blue in the picture the checker sees, and it gets the measured material added and removed, with where.

## What was tried and found

- About 130 real files (3DBenchy in several forms, Voron printer parts as STL and STEP, 3MF Consortium samples, trimesh's test set). Nearly all open. The rest are refused with a reason, such as an open sheet with no inside.
- A Benchy file with 58 gaps and 1,743 triangles facing the wrong way is repaired and says so.
- Lettering laid on a curved cabin wall also landed on the wall behind it. Seen in the picture, not in any number. Only surfaces that face the lettering and are not hidden take it now.
- Joining shells that only touch left hundreds of slivers. Pieces under a millionth of the volume are dropped.
- Splitting a model by height left the top half hanging in the air. It is now set down on the bed beside the lower half.
- 900,000 triangles took 49 s for one change, and 3.6 million took 112 s, close to the limit. Files over 700,000 triangles are now thinned without moving any surface by more than 0.01 mm, and the file details say so.

- Three requests worked out by a stand-in for the AI on real files (Voron display plate, 3MF gear heart, Benchy). Two first tries missed: one had read the picture from below upside down, one had set a word too low. Both got an error with measurements that was enough to fix them, and the instructions now explain the picture from below.
- The checker's large picture showed the side with the most detail, not the side that changed, so new lettering under the plate was not in any picture. The changed side is now the large one, and carved lettering that follows a surface is blue too. A badly removed chimney that all the numbers passed is now plain to see.
- Marking a spot works on uploaded files too. The app names the nearest feature only when it was added in PrintLab and has not been moved since, because the file itself has no named features. The spot, its measurements and the ruled picture share the same coordinates.

## First changes on the live app (Dec 26)

- The first real request (remove a chimney, add a flag pole hole) came back as words: the builder said it could not reach the mesh and changed nothing. A stand-in for the AI had done the same change earlier from the same measurements, so the data was enough and the caution was not.
- Now the builder is told that the measurements are all there is and that a first try is measured and corrected. If the plan found something to change and the first answer still changes nothing, it is sent back once. A second answer in words reaches the user, so a real question still gets asked.
- Sloped faces now come with their height as a formula, the height map has 15 by 11 points instead of 9 by 7, and rounded edges under 0.4 mm are no longer listed.
- Preview said "21,076 triangles" for a file with 225,154. It is a lighter copy for the screen, and it now says so.

- Asked to carve a name into the gear heart and make it 100 mm wide, it carved the name and left the size, because the gears would grow with it. A size for the whole model now always resizes it evenly, and the reply says how much the holes and gaps grew.
- The size table said "Dimension checks passed" over a wrong size, for every kind of model. Its heading now follows the measurements.
- A STEP bracket made 20 mm longer kept its holes, wall and thickness, and got its new hole, in one build.

## Colours of an uploaded 3MF

- Bambu Studio and OrcaSlicer save each colour as a volume with a filament number, and plain 3MF files name a material for each object. Both are read now. A file with one colour is stored, built and shown exactly as before.
- Every colour is kept as its own closed solid next to the whole model. Where two overlap, the later one wins, as in the slicer. After a change each colour is what is left of it inside the finished model, and the main colour takes the rest, so the pieces always add up.
- Resizing, turning, mirroring, stretching and splitting are done to every colour with the whole model's own measurements.
- The preview of a coloured upload has up to 180,000 triangles instead of 36,000. It is sent as shared corners, which fits in one answer of the server. A dog with fur looked like a potato at 36,000. Above 60,000 the preview leaves out the outlines, because every lock of hair has one.
- First real one: a sculpted dog in four colours, 645,000 triangles.

## Print settings of an uploaded 3MF

- A Bambu Studio project is set aside as it arrives (`subscription/print_copy.py`): every object, plate, position, helper shape and painted triangle, next to the repaired model PrintLab works on. Shapes are written again from checked numbers.
- Settings pass `subscription/print-settings.js`. It knows every setting of Bambu Studio that is a number, a switch or a choice, with its limits (`print-options.js`, made by `tools/print-options.py`). Machine code, scripts, paths, links and notes have no rule and stay behind. A preset somebody made becomes the Bambu preset it is based on, plus what was changed in it.
- While nothing is changed, `subscription/print-copy.js` writes the project again, so it prints like the original. Its own supports, tower and flushing win. Another color changes the filament and the flushing only.
- After a change it is one new model. It keeps the presets, layers, walls, infill, brim, nozzle choice and filament settings. Supports, tower and flushing are worked out again. Settings of single parts are kept when all chosen parts share them.
- A project for another printer only passes on what was changed on purpose. The rest is set up for the X2D.
- A project with several plates opens one plate at a time.
- A file that was uploaded before this has to be sent once more. PrintLab notices and reads it again.

## Limits

- Re-posing a figure, resculpting a face or restyling an organic surface.
- Files over 100 MB or 4 million triangles.
- Colours painted on with the brush in the slicer are not shown and are lost when the model is changed. An unchanged download keeps them. Files over 1.5 million triangles open in one colour.
- Material added to a coloured upload gets its main colour, and nothing on it can be painted.
- A backup does not hold the uploaded file itself, so a project moved to another workspace asks for it again.
