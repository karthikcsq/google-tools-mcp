const { default: JestRunner } = require('jest-runner');

module.exports = class BrokerRunner extends JestRunner {
    isSerial = true;
};
