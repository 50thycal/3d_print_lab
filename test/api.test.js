import assert from 'node:assert/strict';
import test from 'node:test';
import { createDesign } from '../api/design.js';
import { bracket, checkPhotoScale, validateDesign } from '../src/spec.js';

const key = 'Bearer sk-example_key_0000';
const photo = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABAQMAAAAl21bKAAAABlBMVEUAAAD///+l2Z/dAAAACklEQVQI12NgAAAAAgAB4iG8MwAAAABJRU5ErkJggg==';

test('hands the model description, photo, measurements, and existing features', async () => {
  const [status, result] = await createDesign({
    description: 'Move each hole inward by 3 mm.',
    measurement: 'Base width 64 mm', image: photo, previous: bracket,
  }, key, async (url, options) => {
    assert.equal(url, 'https://api.openai.com/v1/responses');
    assert.equal(options.headers.authorization, key);
    const input = JSON.parse(options.body);
    assert.equal(input.store, false);
    assert.equal(input.text.format.strict, true);
    const [brief, image] = input.input[0].content;
    assert.equal(image.image_url, photo);
    assert.equal(image.type, 'input_image');
    const parsed = JSON.parse(brief.text);
    assert.equal(parsed.knownMeasurements, 'Base width 64 mm');
    assert.equal(parsed.currentDesign.features.length, 4);
    assert.equal(parsed.description, 'Move each hole inward by 3 mm.');
    return Response.json({
      status: 'completed',
      output: [{ content: [{ type: 'output_text', text: JSON.stringify(bracket) }] }],
    });
  });
  assert.equal(status, 200);
  assert.deepEqual(result.design, bracket);
});

test('rejects missing credentials or remote image URLs before contacting OpenAI', async () => {
  const neverSend = () => assert.fail('rejected input reached OpenAI');
  assert.equal((await createDesign({ image: photo }, '', neverSend))[0], 401);
  assert.equal((await createDesign({ image: 'https://example.com/photo.jpg' }, key, neverSend))[0], 400);
});

test('preserves a photo-scale assumption for review', () => {
  const provisional = validateDesign({ ...bracket, assumptions: ['Estimated width of 64 mm.'] });
  assert.equal(provisional.needsReview, true);
});

test('handles a provider refusal without returning a design', async () => {
  const [status, payload] = await createDesign({ description: 'Bracket' }, key, async () => Response.json({
    status: 'completed', output: [{ content: [{ type: 'refusal', refusal: 'No design.' }] }],
  }));
  assert.equal(status, 422);
  assert.match(payload.error, /could not complete/);
});

test('photo-only generation asks the user to confirm an unscaled result', () => {
  const approximate = checkPhotoScale(bracket, { description: '', measurement: '', image: photo });
  assert.equal(approximate.needsReview, true);
  assert.match(approximate.assumptions[0], /scale/);
  assert.equal(checkPhotoScale(bracket, { description: '64 mm wide', measurement: '', image: photo }).needsReview, false);
});

test('keeps a shelving clarification as a chat turn and supplies it on follow-up', async () => {
  const description = 'I want a modular shelving system.';
  const reply = 'Which joint should we prototype first, and what does it need to fit?';
  const send = answer => Response.json({
    status: 'completed',
    output: [{ content: [{ type: 'output_text', text: JSON.stringify(answer) }] }],
  });
  const choices = ['Start with the corner connector', 'Help me measure the stock'];
  assert.deepEqual(await createDesign({ description }, key, () => send({ reply, design: null, choices })),
    [200, { reply, design: null, choices, model: 'gpt-5.4-mini' }]);
  const conversation = [{ role: 'user', text: description }, { role: 'assistant', text: reply }];
  const result = await createDesign({ description: 'Start with the corner connector.', conversation, previous: bracket },
    key, (_, options) => {
      const body = JSON.parse(options.body);
      assert.deepEqual(body.text.format.schema.required, ['reply', 'design', 'choices', 'checks']);
      const brief = JSON.parse(body.input[0].content[0].text);
      assert.deepEqual(brief.conversation, conversation);
      assert.deepEqual(brief.currentDesign, bracket);
      return send({ reply: 'What size is the stock?', design: null });
    });
  assert.equal(result[0], 200);
  assert.equal(result[1].reply, 'What size is the stock?');
  assert.equal(result[1].design, null);
  assert.equal(result[1].choices.length, 3);
});

test('uses the 1-inch grid only with an attached photo and keeps estimates provisional', async () => {
  const answer = async (_, options) => {
    const body = JSON.parse(options.body);
    const input = JSON.parse(body.input[0].content[0].text);
    assert.equal(input.referenceGrid?.squareSizeMm, input.referencePhoto ? 25.4 : undefined);
    return Response.json({
      status: 'completed', model: 'gpt-5.4-mini-2026-03-17',
      output: [{ content: [{ type: 'output_text', text: JSON.stringify(bracket) }] }],
    });
  };
  const [status, withGrid] = await createDesign({
    description: 'The base is 64 mm wide.', image: photo, photoGrid: true,
  }, key, answer);
  assert.equal(status, 200);
  assert.equal(withGrid.design.needsReview, true);
  assert.match(withGrid.design.assumptions.at(-1), /thickness/);
  assert.equal(withGrid.model, 'gpt-5.4-mini-2026-03-17');
  const [textStatus, withoutPhoto] = await createDesign({ description: 'Make a bracket.', photoGrid: true }, key, answer);
  assert.equal(textStatus, 200);
  assert.equal(withoutPhoto.design.needsReview, false);
});

test('passes custom square spacing in millimeters and rejects invalid scale', async () => {
  const input = { description: 'Use the grid for rough scale.', image: photo, photoGridMm: 12.7 };
  const [status, result] = await createDesign(input, key, async (_, options) => {
    const inputText = JSON.parse(options.body).input[0].content[0].text;
    assert.equal(JSON.parse(inputText).referenceGrid.squareSizeMm, 12.7);
    return Response.json({
      status: 'completed',
      output: [{ content: [{ type: 'output_text', text: JSON.stringify(bracket) }] }],
    });
  });
  assert.equal(status, 200);
  assert.match(result.design.assumptions.at(-1), /12.7 mm grid/);
  assert.equal((await createDesign({ ...input, photoGridMm: -2 }, key, () => assert.fail('Invalid grid reached the model')))[0], 400);
});

test('sends all reference photos in order and assigns the scale grid to the first photo', async () => {
  const angle = 'data:image/png;base64,YW5nbGU=';
  const [status] = await createDesign({ images: [photo, angle], photoGridMm: 10 }, key, async (_, options) => {
    const [brief, ...photos] = JSON.parse(options.body).input[0].content;
    assert.deepEqual(photos.map(item => item.image_url), [photo, angle]);
    const input = JSON.parse(brief.text);
    assert.equal(input.referencePhotoCount, 2);
    assert.equal(input.referenceGrid.photoNumber, 1);
    assert.equal(input.referenceGrid.squareSizeMm, 10);
    return Response.json({ status: 'completed',
      output: [{ content: [{ type: 'output_text', text: JSON.stringify(bracket) }] }] });
  });
  assert.equal(status, 200);
  const noRequest = () => assert.fail('An invalid upload reached the model');
  assert.equal((await createDesign({ images: Array(6).fill(photo) }, key, noRequest))[0], 400);
  const large = 'data:image/png;base64,' + 'A'.repeat(1_500_000);
  assert.equal((await createDesign({ images: [large, large] }, key, noRequest))[0], 400);
  assert.equal((await createDesign({ images: [photo, 'https://example.com/angle.png'] }, key, noRequest))[0], 400);
});
