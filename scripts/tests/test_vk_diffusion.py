"""vk_diffusion without a GPU: tiles, blending, noise, colours, manifests, engine records.

The tensor tests need torch and are skipped without it. Run:
  python -m unittest scripts/tests/test_vk_diffusion.py -v
"""
import importlib.util
import json
from pathlib import Path
import sys
import tempfile
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'include'))
import vk_diffusion as vkd

needs_torch = unittest.skipUnless(importlib.util.find_spec('torch'), 'torch is not installed')


class Grid(unittest.TestCase):
    def test_covers_every_position(self):
        for length in range(64, 400):
            starts = vkd.grid(length, 64, 8)
            self.assertEqual((starts[0], starts[-1] + 64), (0, length))
            self.assertTrue(all(b - a <= 56 for a, b in zip(starts, starts[1:])), length)

    def test_480p_at_twice_the_size_is_eight_tiles(self):
        self.assertEqual(len(vkd.grid(120, 64, 8)) * len(vkd.grid(214, 64, 8)), 8)

    def test_smaller_than_a_tile_is_refused(self):
        with self.assertRaises(ValueError): vkd.grid(63, 64, 8)

    def test_padded_size(self):
        self.assertEqual(vkd.padded_size(960, 1708, 16, 512), (960, 1712))
        self.assertEqual(vkd.padded_size(200, 513, 16, 512), (512, 528))


class Manifest(unittest.TestCase):
    def setUp(self):
        self.root = tempfile.TemporaryDirectory(); self.addCleanup(self.root.cleanup)
        self.folder = Path(self.root.name).resolve() / 'model'; self.folder.mkdir()
        (self.folder / 'a.safetensors').write_bytes(b'x')

    def load(self, **changes):
        data = {'schema': 1, 'id': 'm', 'version': '1', 'name': 'M', 'runner': 'vosr2', 'weights': {'a': 'a.safetensors'}, **changes}
        (self.folder / 'M.vkmodel').write_text(json.dumps(data))
        return vkd.load_manifest(self.folder / 'M.vkmodel')

    def test_weights_become_absolute(self):
        self.assertEqual(self.load()['weights'], {'a': self.folder / 'a.safetensors'})

    def test_refusals(self):
        (self.folder.parent / 'out.safetensors').write_bytes(b'x'); (self.folder / 'a.pth').write_bytes(b'x')
        for changes, words in (({'schema': 2}, 'newer Vapourkit'), ({'runner': 'os'}, 'cannot run'),
                               ({'weights': {'a': '../out.safetensors'}}, 'outside its folder'), ({'weights': {'a': 'a.pth'}}, 'outside its folder'),
                               ({'weights': {'a': 'gone.safetensors'}}, 'is missing')):
            with self.subTest(changes), self.assertRaisesRegex(RuntimeError, words): self.load(**changes)

    def test_engine_needs_a_matching_record(self):
        engine = self.folder / 'x.engine'; identity = {'gpu': 'A', 'abi': 1}
        self.assertFalse(vkd.engine_ready(engine, identity))
        engine.write_bytes(b'e'); self.assertFalse(vkd.engine_ready(engine, identity))
        (self.folder / 'x.engine.json').write_text(json.dumps(identity)); self.assertTrue(vkd.engine_ready(engine, identity))
        self.assertFalse(vkd.engine_ready(engine, {**identity, 'gpu': 'B'}))


@needs_torch
class Pictures(unittest.TestCase):
    def test_blending_equal_tiles_gives_the_picture_back(self):
        import torch
        picture = torch.rand(1, 3, 150, 210)
        for weight in (vkd.ramp(64, 8), vkd.gaussian(64)):
            blend = vkd.Blend(3, 150, 210, weight)
            for y in vkd.grid(150, 64, 8):
                for x in vkd.grid(210, 64, 8): blend.add(y, x, picture[..., y:y + 64, x:x + 64])
            self.assertLess(float((blend.result() - picture).abs().max()), 1e-5)

    def test_noise_depends_only_on_seed_and_size(self):
        import torch
        self.assertTrue(torch.equal(vkd.seeded_noise(16, 64, 70, 42), vkd.seeded_noise(16, 64, 70, 42)))
        self.assertFalse(torch.equal(vkd.seeded_noise(16, 64, 70, 42), vkd.seeded_noise(16, 64, 70, 43)))

    def test_colour_match_undoes_a_tint(self):
        import torch
        source = torch.rand(1, 3, 96, 96) * 0.2 + 0.4
        tinted = source + torch.tensor([0.1, -0.1, 0.05]).view(1, 3, 1, 1)
        self.assertLess(float((vkd.match_colors(tinted, source) - source).abs().max()), 1e-5)

    def test_small_pictures_are_padded_and_matched(self):
        import torch
        picture = torch.rand(1, 3, 10, 300)
        padded = vkd.pad_picture(picture, 512, 512)
        self.assertEqual(tuple(padded.shape), (1, 3, 512, 512))
        self.assertTrue(torch.equal(padded[..., :10, :300], picture))
        self.assertEqual(tuple(vkd.match_colors(picture, picture).shape), (1, 3, 10, 300))

    def test_vosr2_frame_keeps_size_and_position(self):
        """With stand-ins that predict nothing to remove, the frame comes back in place."""
        import torch
        import torch.nn.functional as F
        import vk_vosr2
        def encoder(x): return F.avg_pool2d(x, 8).mean(1, keepdim=True).repeat(1, 16, 1, 1)
        engines = {'encoder': encoder, 'vision': lambda x: x, 'decoder': lambda x: F.interpolate(x[:, :3], scale_factor=8.0),
                   'transformer': lambda x, tokens: x[:, 16:] - x[:, :16]}
        picture = torch.linspace(0, 1, 700).view(1, 1, 1, 700).repeat(1, 3, 530, 1)
        made = vk_vosr2.Runner(engines, device='cpu').frame(picture)
        self.assertEqual(made.shape, picture.shape)
        self.assertLess(float((made - picture).abs()[..., :690].max()), 0.02)


if __name__ == '__main__': unittest.main()
