const db = require('../db');

const serviceReadOptions = { serviceView: true };

function get(sql, params = []) {
  return db.get(sql, params, serviceReadOptions);
}

function all(sql, params = []) {
  return db.all(sql, params, serviceReadOptions);
}

module.exports = {
  run: db.run,
  get,
  all,
  transaction: db.transaction,
  requireBusinessTransaction: db.requireBusinessTransaction,
};
