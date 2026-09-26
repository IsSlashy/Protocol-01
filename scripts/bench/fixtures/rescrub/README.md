Synthetic run directories for scripts/bench/rescrub.test.mts. Nothing here
comes from a real run: every leaf number is 2^15 or more (40011 and up), and
the pool tree is 15 deep, so none of them can be a real leaf. The payee and
the signature are made up. The tests copy these directories to a temporary
directory before any in-place run, and check that --out leaves them as they are.

- run-fixture: a withdrawal run shaped like run-20260923T042841Z (two raw logs
  whose route line carries a job id with a leaf, one raw log already clean,
  JSON, markdown and a signature list outside raw/).
- run-leaky: a run whose withdrawal.json (outside raw/) carries a job id with a
  leaf: the tool must refuse it and write nothing.
