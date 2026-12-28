import postgres from 'postgres';
import { temporaryDatabase as cluster } from '../temporary-postgres.ts';
export { waitForMemory } from '../temporary-postgres.ts';
export async function temporaryDatabase() {
  const instance = await cluster();
  try {
    const client = postgres(`postgres://postgres:${instance.password}@127.0.0.1:${instance.port}/postgres`, {
      max: 1,
    });
    try {
      await client`create database accthub_demo`;
    } finally {
      await client.end();
    }
    return instance;
  } catch (error) {
    instance.close();
    throw error;
  }
}
