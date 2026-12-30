#!/usr/bin/env bash
# Validates every corpus model (owned cases and vendored upstream files) against the OMG BPMN 2.0 XML schema. The schema
# is not vendored: fetch BPMN20.xsd, Semantic.xsd, BPMNDI.xsd, DI.xsd and DC.xsd from
# https://www.omg.org/spec/BPMN/20100501/ into an empty directory and pass it. Needs xmllint (libxml2).
#
#   bash packages/bpmn-corpus/tools/validate-xsd.sh <xsd-dir>
set -euo pipefail
XSD_DIR="${1:?usage: validate-xsd.sh <directory holding BPMN20.xsd>}"
[ -f "$XSD_DIR/BPMN20.xsd" ] || { printf '%s\n' "validate-xsd: $XSD_DIR/BPMN20.xsd not found" >&2; exit 2; }
command -v xmllint >/dev/null || { printf '%s\n' 'validate-xsd: xmllint not found' >&2; exit 2; }
CORPUS="$(cd "$(dirname "$0")/../corpus" && pwd)"
find "$CORPUS/cases" "$CORPUS/upstream" \( -name '*.bpmn' -o -name '*.bpmn20.xml' \) -print0 | sort -z | xargs -0 xmllint --noout --schema "$XSD_DIR/BPMN20.xsd"
