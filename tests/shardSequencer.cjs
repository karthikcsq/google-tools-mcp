const { default: Sequencer } = require('@jest/test-sequencer');

// Broker suites run one at a time, so their durations add straight onto a
// shard's wall time. Deal them round-robin across shards and let Jest's
// default hash split the parallel suites, instead of hashing every suite into
// one pool, which put all serial broker suites in the same CI shard.
module.exports = class ShardSequencer extends Sequencer {
    shard(tests, { shardIndex, shardCount }) {
        const isBroker = test => test.context.config.displayName?.name === 'broker';
        const broker = tests.filter(isBroker).sort((a, b) => (a.path < b.path ? -1 : 1));
        const parallel = super.shard(tests.filter(test => !isBroker(test)), { shardIndex, shardCount });
        return [...parallel, ...broker.filter((_, i) => i % shardCount === shardIndex - 1)];
    }
};
