import { SCHEMA } from './schema.js';

// Драйвер предоставляет две функции. Запрос записывается как [sql, ...параметры].
//   query(list) - выполнить по порядку, вернуть строки каждого запроса
//   batch(list) - то же одной транзакцией: либо всё, либо ничего
export async function createDb(driver) {
  await driver.batch(SCHEMA);
  return {
    query: driver.query,
    batch: driver.batch,
    close: driver.close,
    all: async (...stmt) => (await driver.query([stmt]))[0],
    get: async (...stmt) => (await driver.query([stmt]))[0][0],
    run: async (...stmt) => { await driver.query([stmt]); },
  };
}
