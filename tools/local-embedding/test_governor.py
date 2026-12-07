import unittest
from governor import GpuPolicy


class GovernorTest(unittest.TestCase):
    def test_device_contention_holds_work(self):
        p = GpuPolicy(50, 77)
        self.assertGreater(p.permit(1., 55, 10), 0)
        self.assertEqual(p.permit(2., 55, 49), 0)
        self.assertEqual(p.permit(3., 55, 46), 0)
        self.assertGreater(p.permit(4., 55, 42), 0)

    def test_cooling_is_hysteretic_and_starts_slowly(self):
        p = GpuPolicy(50, 77)
        self.assertEqual(p.permit(1., 67, 25), 0)
        self.assertEqual(p.permit(2., 62, 25), 0)
        self.assertGreater(p.permit(3.1, 62, 25), 0)
        self.assertLessEqual(p.feedback, 140)
        with self.assertRaisesRegex(RuntimeError, 'cutoff'):
            p.permit(4., 69, 25)

    def test_invalid_quota_and_configured_headroom(self):
        for value in [0, 101, 12.5, True]:
            with self.assertRaises(ValueError):
                GpuPolicy(value, 77)
        self.assertEqual(GpuPolicy(25, 70).stop_c, 62)

    def test_stable_warm_device_keeps_a_bounded_work_budget(self):
        p = GpuPolicy(50, 77)
        for i in range(80):
            budget = p.permit(i * .5, 63, 24)
        self.assertGreater(budget, 300)
        self.assertLessEqual(budget, 520)


if __name__ == '__main__':
    unittest.main()
