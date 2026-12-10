// Execute after compiling the standalone helper with tsc (see REC-12 instructions).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { estimateProductUpdateProgress: estimate, formatEstimatedDuration: format } = require(process.env.REC12_HELPER || '../../.rec12-test/progress-estimate.js');
const start = Date.parse('2026-12-10T15:00:00Z');
const input = { status: 'processing', expectedRows: 1000, completedRows: 200, startedAt: new Date(start).toISOString(), observedAt: start + 60000 };
test('estimates on completed sheet rows', () => { assert.deepEqual(estimate(input), { rowsPerMinute: 200, remainingSeconds: 240 }); });
test('does not estimate before enough evidence', () => { assert.equal(estimate({...input, completedRows: 0}), null); assert.equal(estimate({...input, observedAt: start+9000}), null); });
test('does not estimate without reliable total or observation', () => { for(const patch of [{expectedRows:null},{expectedRows:0},{observedAt:null},{startedAt:'invalid'},{completedRows:1001}]) assert.equal(estimate({...input,...patch}),null); });
test('hides estimate during failure, disconnect or completion', () => { for(const patch of [{status:'failed'},{status:'completed'},{status:'pending'},{connectionError:true},{completedRows:1000}]) assert.equal(estimate({...input,...patch}),null); });
test('formats conservative rounded duration', () => { assert.equal(format(5),'menos de 1 min'); assert.equal(format(61),'2 min'); assert.equal(format(3660),'1 h 1 min'); });
