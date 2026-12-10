# SPDX-License-Identifier: AGPL-3.0-only
"""Acceptance test for P3.06 (gate G-10 remainder): contributor agreement options in ADR-0014.

Expected content comes from the task: CLA vs DCO vs none under AGPL-3.0-only, the consequences for separate
commercial licensing, and a recommendation for owner task M04 — while the decision itself stays open and the
"no external contribution is merged" rule stays in force until M04 is done.
"""
from __future__ import annotations

import re
import unittest
from pathlib import Path

REPO = Path(__file__).resolve().parents[3]
ADR = REPO / 'docs' / 'adr' / '0014-license-cla-dependency-policy.md'
LICENSING = REPO / 'docs' / 'self-hosting' / 'licensing.md'
OPTIONS_HEADING = '### Contributor agreement options (G-10, P3.06)'


def section(text: str, heading: str) -> str:
    start = text.index(heading)
    level = heading.split(' ', 1)[0]
    rest = text[start + len(heading):]
    m = re.search(rf'^#{{1,{len(level)}}} ', rest, flags=re.M)
    return rest[: m.start()] if m else rest


class ContributorAgreementOptions(unittest.TestCase):
    def setUp(self) -> None:
        self.adr = ADR.read_text(encoding='utf-8')
        self.assertIn(OPTIONS_HEADING, self.adr)
        self.options = section(self.adr, OPTIONS_HEADING)

    def test_compares_cla_dco_and_none(self) -> None:
        rows = [line for line in self.options.splitlines() if line.startswith('| ')]
        names = ' '.join(row.split('|')[1] for row in rows)
        for option in ('CLA', 'DCO', 'No agreement'):
            self.assertIn(option, names, f'option row missing: {option}')

    def test_states_commercial_licensing_consequence_for_each_option(self) -> None:
        self.assertIn('Separate commercial license', self.options)
        header = next(line for line in self.options.splitlines() if 'Separate commercial license' in line)
        col = [c.strip() for c in header.split('|')].index('Separate commercial license')
        for line in self.options.splitlines():
            if line.startswith('| ') and any(k in line.split('|')[1] for k in ('CLA', 'DCO', 'No agreement')):
                cell = [c.strip() for c in line.split('|')][col]
                self.assertTrue(cell, f'empty commercial-licensing cell in: {line}')
        # inbound=outbound options cannot relicense contributed code; that is the core consequence
        self.assertRegex(self.options, r'inbound=outbound')
        self.assertRegex(self.options, r'AGPL-3\.0-only.{0,40}(only|no later version)|-only.{0,80}consent')

    def test_recommendation_for_m04_without_deciding(self) -> None:
        self.assertRegex(self.options, r'\*\*\[RECOMMENDATION[^\]]*\]')
        self.assertIn('M04', self.options)
        self.assertNotIn('[DECISION]', self.options)
        # the merge stop stays until the owner decides
        self.assertIn('no external contribution is merged', self.adr)
        # P3.08 (docs:check D7) rewrote the Status line to "contributor agreement pending M04"; same meaning.
        self.assertRegex(self.adr, r'\*\*Status:\*\*.*(CLA decision|contributor agreement) pending')

    def test_licensing_doc_points_to_options(self) -> None:
        text = LICENSING.read_text(encoding='utf-8')
        contrib = section(text, '## Contributor agreement')
        self.assertIn('0014-license-cla-dependency-policy.md#contributor-agreement-options-g-10-p306', contrib)
        self.assertIn('M04', contrib)


if __name__ == '__main__':
    unittest.main()
