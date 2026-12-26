// SPDX-License-Identifier: AGPL-3.0-only
// Every language at once, for the tests (tests/setup.ts) and the e2e harnesses. Nothing in the app imports it.
import { addCatalogue } from './index';
import tr from './locales/tr.json';

addCatalogue('tr', tr);
