export const BF16_PRECISION_HINT =
  'BF16 avoids FP16 overflow but is 8× coarser. Prefer FP16 unless FP16 builds fail or show black/NaN output; video models may shimmer on fine lines in BF16.';
