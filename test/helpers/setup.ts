import { beforeEach } from "vitest";
// The feeMetrics module keeps an in-process TTL cache of Meteora /pools rows so
// the guardian cycle and the decision-log enrichment don't double-fetch the
// same pool. That cache survives across tests, leaking state between cases that
// reuse the same pool address. Clear it before every test so each case sees a
// cold cache (and therefore the fetchImpl it set up, not a prior test's).
import { _clearPoolRowCache } from "../../src/screening/feeMetrics.js";
// Same pattern for the gmgn module: it memoizes the resolved GMGN_CLI_PATH and
// warning flags across calls, which leaks between tests.
import { _resetGmgnResolver } from "../../src/screening/gmgn.js";

beforeEach(() => {
  _clearPoolRowCache();
  _resetGmgnResolver();
});
