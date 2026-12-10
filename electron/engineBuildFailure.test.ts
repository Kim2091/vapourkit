import { describe, expect, it } from 'vitest';
import { describeEngineBuildFailure } from './engineBuildFailure';

// Lines from a laptop test's build logs (CelFormer v3, whose window
// attention reshapes to 9 dimensions).
const nineDims = [
  'Engine build failed with code 1: [vk-build] begin Building TensorRT engine: celformer_v3_60k_x2_fp32',
  'ONNX parse error: In node 183 with name: /groups.0/blocks.0/Reshape_4 and operator: Reshape (parseNode): INVALID_NODE: Invalid Node - /groups.0/blocks.0/Reshape_4',
  'ITensor::getDimensions: Error Code 4: API Usage Error (/groups.0/blocks.0/Reshape_4: IShuffleLayer `reshape_dims` must have num dims <= Dims::MAX_DIMS. Num dims: 9. In nvinfer1::builder::lowerParams at C:\\_src\\optimizer\\common\\nodes\\shuffleNode.cpp:399)',
  'Error: TensorRT engine build failed: TensorRT could not parse the generated mixed-precision ONNX model.',
  'No engine was written.',
  '[vk-build] end celformer_v3_60k_x2_fp32',
].join('\n');

describe('a failed engine build, in a sentence', () => {
  it('names a tensor with more than 8 dimensions, which TensorRT cannot run', () => {
    const failure = describeEngineBuildFailure(nineDims);
    expect(failure.summary).toMatch(/^This model uses a tensor with 9 dimensions, and TensorRT can only run tensors with up to 8/);
    // The whole output stays available behind Details.
    expect(failure.details).toBe(nineDims);
  });

  it('never says an engine was kept when none existed', () => {
    expect(describeEngineBuildFailure(nineDims).summary).not.toMatch(/kept/);
    const rebuild = nineDims.replace('No engine was written.', 'The new engine was not used; the engine that was already there was kept.');
    expect(describeEngineBuildFailure(rebuild).summary).toMatch(/The engine you already had was kept\.$/);
  });

  it('says TensorRT could not read the file for an initializer or parse error', () => {
    const initializer = 'Error: TensorRT engine build failed: Failed to import initializer: expand_8 (convertOnnxWeights)\nNo engine was written.';
    expect(describeEngineBuildFailure(initializer).summary).toBe(
      'TensorRT could not read this ONNX file: it failed to load the weights "expand_8", so no engine was built.');
    const parse = 'ONNX parse error: In node 12 with name: Foo and operator: Bar (parseNode): INVALID_NODE';
    expect(describeEngineBuildFailure(parse).summary).toMatch(/^TensorRT could not read this ONNX file, so no engine was built\./);
  });

  it('says only that it failed when the cause is not one it knows, and puts the BF16 advice first', () => {
    expect(describeEngineBuildFailure('Error: out of memory').summary).toBe('The TensorRT engine build failed.');
    expect(describeEngineBuildFailure('Could not find any implementation for node', 'Build it as FP16.').summary).toBe('Build it as FP16.');
  });
});
