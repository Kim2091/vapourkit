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

  it('says at which size a finished engine gave a wrong or unusable picture', () => {
    const wrong = (precision: string) => `Error: TensorRT engine build failed: Engine validation failed (larger-picture-mismatch): {"comparedWithShape": [1, 27, 240, 240], "inputShape": [1, 27, 1088, 1920], "precision": "${precision}"}\nNo engine was written.`;
    expect(describeEngineBuildFailure(wrong('fp16')).summary).toBe(
      "The finished engine gave a wrong picture at 1920x1088, although it was right at a small size, so it was not used. Build the model's FP32 file at BF16 or FP32 instead.");
    expect(describeEngineBuildFailure(wrong('bf16')).summary).toMatch(/file at FP32 instead\.$/);
    // From a tester's log (1x-ATLA_bf16, TensorRT 11.5).
    const unusable = 'Error: TensorRT engine build failed: Engine validation failed (nonfinite-output): {"engineInputType": "datatype.float", "frame": 0, "inputShape": [1, 27, 240, 240]}\nNo engine was written.';
    expect(describeEngineBuildFailure(unusable).summary).toBe(
      'The finished engine gave no usable picture in its test run at 240x240, so it was not used. Try another precision.');
  });

  it('says only that it failed when the cause is not one it knows, and puts the BF16 advice first', () => {
    expect(describeEngineBuildFailure('Error: out of memory').summary).toBe('The TensorRT engine build failed.');
    expect(describeEngineBuildFailure('Could not find any implementation for node', 'Build it as FP16.').summary).toBe('Build it as FP16.');
  });
});

// Lines from the Windows laptop test of 2026-12-11 (RTX 5080 Laptop, 16 GB).
describe('builds that fail for a reason people can act on', () => {
  it('says the GPU ran out of video memory, for which size, and what to try', () => {
    const output = [
      '[TRT] [W] UNSUPPORTED_STATE: Skipping tactic 0 due to insufficient memory on requested size of 17074024558 detected for tactic 0x0000000000000000.',
      '[TRT] [E] IBuilder::buildSerializedNetwork: Error Code 10: Internal Error (Could not find any implementation for node {ForeignNode[/Pad_50.../Slice_2]}.)',
      'Error: TensorRT engine build failed: TensorRT named multiple equally likely failing nodes; refusing to guess an FP32 fallback island automatically.',
    ].join('\n');
    expect(describeEngineBuildFailure(output, null, { sizePhrase: 'up to 4K' }).summary).toBe(
      'Your GPU ran out of video memory building for up to 4K (TensorRT asked for about 17 GB). Try Up to 1080p, or a smaller custom size.');
  });

  it('does not call a skipped tactic out of memory when the build failed for another reason', () => {
    const output = 'Skipping tactic 3 due to insufficient memory on requested size of 900000000\nONNX parse error: In node 12 (parseNode): INVALID_NODE';
    expect(describeEngineBuildFailure(output).summary).toMatch(/^TensorRT could not read this ONNX file/);
  });

  it('says an FP16 export builds only at FP16', () => {
    const bf16 = 'Error: TensorRT engine build failed: --bf16 was requested, but the ONNX is already typed as FLOAT16. Use an ONNX with the requested precision or select matching build precision.';
    expect(describeEngineBuildFailure(bf16).summary).toBe('This model was exported at FP16, so it can only be built at FP16, not BF16.');
    const fp32 = 'Error: TensorRT engine build failed: This export already contains low-precision tensors. Select the matching precision or import an original FP32 export for FP32 execution.';
    expect(describeEngineBuildFailure(fp32).summary).toMatch(/^This model was exported at FP16 or BF16, so it can't be built at FP32/);
  });
});
