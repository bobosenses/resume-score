'use strict';

module.exports = {
    scoring: require('./application/scoring-service'),
    generation: require('./application/generation-service'),
    agent1: require('./infrastructure/agent1'),
    rules: require('./domain/rules'),
    agent2: require('./domain/agent2'),
    rank: require('./domain/rank'),
    profileVersion: require('./domain/profile-version'),
};
