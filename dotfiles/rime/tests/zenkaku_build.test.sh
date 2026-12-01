#!/usr/bin/env bash
# Fixture build tests for the declaration contracts of zenkaku.build.ts:
# rules input errors, duplicate merging, conflict errors, acceptance
# surface, and keys input errors and completeness. Each fixture is a minimal
# declaration fed through --declaration; a case checks the build exit code
# and the generated dictionary or runtime records. Run with:
# bash tests/zenkaku_build.test.sh
set -euo pipefail

rime_dir="$(cd "$(dirname "$0")/.." && pwd)"
scratch="$(mktemp -d "${TMPDIR:-/tmp}/dotfiles-zenkaku-build-test.XXXXXXXX")"
cleanup() { rm -rf "$scratch"; }
trap cleanup EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM

command -v bun >/dev/null || { echo "bun is required" >&2; exit 1; }

keys_block="$(awk '/^keys:/,0' "$rime_dir/zenkaku.data.yaml")"
[ -n "$keys_block" ] || { echo "cannot extract the keys block from zenkaku.data.yaml" >&2; exit 1; }
declared_keys="$(awk '/^keys:/{f = 1; next} f && NF {c++} END {print c + 0}' "$rime_dir/zenkaku.data.yaml")"

fixture="$scratch/fixture.yaml"
output="$scratch/output.dict.yaml"
rules="$scratch/lua/kagiroi/zenkaku_rules.lua"
text="$scratch/lua/kagiroi/zenkaku_text.lua"

passes=0
failures=0

header="name: kagiroi_dotfiles_zenkaku_test
rows:
  \"\": [あ, い, う, え, お]
  k: [か, き, く, け, こ]
  t: [た, \"\", つ, て, と]
  ly: [ゃ, \"\", ゅ, \"\", ょ]
singles:
  nn: ん
postroma: []"

make_fixture() {
    printf '%s\n%s\n%s\n' "$header" "$1" "$keys_block" > "$fixture"
}

make_fixture_with_keys() {
    printf '%s\n%s\n%s\n' "$header" 'rules: []' "$1" > "$fixture"
}

run_build() {
    bun "$rime_dir/zenkaku.build.ts" --declaration "$fixture" --output "$output"
}

assert_build_succeeds() {
    local label="$1" err
    if err="$(run_build 2>&1 >/dev/null)"; then
        passes=$((passes + 1))
    else
        echo "FAIL: $label: build failed:" >&2
        sed 's/^/    /' <<<"$err" >&2
        failures=$((failures + 1))
    fi
}

assert_build_fails_with() {
    local label="$1" message="$2" err
    if err="$(run_build 2>&1 >/dev/null)"; then
        echo "FAIL: $label: build succeeded, expected failure with \"$message\"" >&2
        failures=$((failures + 1))
    elif grep -qF -- "$message" <<<"$err"; then
        passes=$((passes + 1))
    else
        echo "FAIL: $label: build failed without \"$message\":" >&2
        sed 's/^/    /' <<<"$err" >&2
        failures=$((failures + 1))
    fi
}

assert_contains() {
    local label="$1" file="$2" needle="$3"
    if grep -qF -- "$needle" "$file"; then
        passes=$((passes + 1))
    else
        echo "FAIL: $label: '$needle' not found in $file" >&2
        failures=$((failures + 1))
    fi
}

assert_not_contains() {
    local label="$1" file="$2" needle="$3"
    if grep -qF -- "$needle" "$file"; then
        echo "FAIL: $label: '$needle' found in $file" >&2
        failures=$((failures + 1))
    else
        passes=$((passes + 1))
    fi
}

assert_line_count() {
    local label="$1" file="$2" pattern="$3" expected="$4" count
    count="$(grep -cE -- "$pattern" "$file" || true)"
    if [ "$count" -eq "$expected" ]; then
        passes=$((passes + 1))
    else
        echo "FAIL: $label: expected $expected match(es) of '$pattern' in $file, got $count" >&2
        failures=$((failures + 1))
    fi
}

# ---------- C1: rules input error contract ----------

make_fixture ""
assert_build_fails_with "C1 missing rules" "rules must be a list"

make_fixture "rules: 3"
assert_build_fails_with "C1 rules not a list" "rules must be a list"

make_fixture "rules:
  - { when_before: [\$same], to: っ }"
assert_build_fails_with "C1 missing from" "rules.from must be a nonempty list of strings"

make_fixture "rules:
  - { from: [k], to: っ }"
assert_build_fails_with "C1 missing suffixes or when_before" "must specify exactly one of suffixes or when_before"

make_fixture "rules:
  - { from: [k], when_before: [\$same] }"
assert_build_fails_with "C1 missing replacement" "must specify exactly one of to or column"

make_fixture "rules:
  - { from: [K], when_before: [\$same], to: っ }"
assert_build_fails_with "C1 invalid from value" "rules.from must be a list of single lowercase letters with when_before"

make_fixture "rules:
  - { from: [k], when_before: [\$same], to: っ, note: x }"
assert_build_fails_with "C1 unknown field" "must be mappings with known fields"

make_fixture "rules:
  - { from: [k], when_before: [\$other], to: っ }"
assert_build_fails_with "C1 invalid reserved word" "rules.when_before must be a nonempty list of single lowercase letters, \$same, or \$convert"

for legacy in families conditionals prefixes; do
    make_fixture "rules: []
$legacy: []"
    assert_build_fails_with "C1 $legacy rejected with valid rules" "$legacy is not supported"
done

make_fixture "rules:
  - { from: [k], to: っ, suffixes: { ya: ゃ }, when_before: [t] }"
assert_build_fails_with "C1 suffixes and when_before are exclusive" "must specify exactly one of suffixes or when_before"

make_fixture "rules:
  - { from: [k], to: っ, when_before: [t], exclude: [] }"
assert_build_fails_with "C1 exclude requires suffixes" "rules.exclude requires suffixes"

make_fixture "rules:
  - { from: [k], column: i, suffixes: { ya: 1 } }"
assert_build_fails_with "C1 rejects non-string suffix output" "rules.suffixes must be a mapping of spellings to strings"

make_fixture 'rules:
  - { from: [k], column: i, suffixes: { null: ゃ, "": ゅ } }'
assert_build_fails_with "C1 rejects non-string suffix keys" "rules.suffixes must be a mapping of spellings to strings"

make_fixture 'rules:
  - { from: [k], column: i, suffixes: !!set { ya: null } }'
assert_build_fails_with "C1 rejects a set of suffixes" "rules.suffixes must be a mapping of spellings to strings"

make_fixture "rules:
  - { from: [k], column: i, suffixes: { ya: ゃ }, exclude: ['['] }"
assert_build_fails_with "C1 rejects invalid regular expressions" "rules.exclude has an invalid regular expression"

# ---------- C2: equal duplicate merging ----------

make_fixture "rules:
  - { from: [k], when_before: [\$same], to: っ }
  - { from: [k], suffixes: { k: k }, to: っ }"
assert_build_succeeds "C2 equal dictionary duplicates across rule forms"
assert_line_count "C2 merged dictionary record" "$output" $'^っk\tkk\t1$' 1

make_fixture "rules:
  - { from: [n], when_before: [\$convert], to: ん }
  - { from: [n], when_before: [\$convert], to: ん }"
assert_build_succeeds "C2 equal convert duplicates"
assert_line_count "C2 merged pending entry" "$rules" '^[[:space:]]+\["n"\] = "ん",' 1

# ---------- C3: conflict errors ----------

make_fixture "rules:
  - { from: [k], when_before: [\$same], to: っ }
  - { from: [k], suffixes: { k: k }, to: く }"
assert_build_fails_with "C3 generated mapping conflict across rule forms" "conflicting mapping"

make_fixture "rules:
  - { from: [n], when_before: [\$convert], to: ん }
  - { from: [n], when_before: [\$convert], to: ぬ }"
assert_build_fails_with "C3 convert mapping conflict" "conflicting convert mapping"

# ---------- C4: rules acceptance surface ----------

make_fixture "rules: []"
assert_build_succeeds "C4 empty rules accepted"
assert_contains "C4 keeps an empty pending table" "$rules" '    pending = {'
assert_line_count "C4 empty pending has no entries" "$rules" '^[[:space:]]+\[' 0

make_fixture "rules:
  - { from: [k], when_before: [\$same, \$convert], to: っ }"
assert_build_succeeds "C4 letter condition and convert combined"
assert_line_count "C4 letter record from combined entry" "$output" $'^っk\tkk\t1$' 1
assert_contains "C4 pending entry from combined entry" "$rules" '["k"] = "っ"'
assert_not_contains "C4 convert adds no bare letter to the dictionary" "$output" $'\tk\t'
assert_not_contains "C4 convert is not a dictionary spelling" "$output" $'\tk$convert\t'

# ---------- C5: consonants_except ----------

make_fixture "rules:
  - { from: [k], when_before: { consonants_except: [k] }, to: か }"
assert_build_succeeds "C5 expands the complement of the listed row keys"
assert_line_count "C5 includes the remaining single-letter row" "$output" $'^かt\tkt\t1$' 1
assert_not_contains "C5 omits the excluded row" "$output" $'\tkk\t'
assert_not_contains "C5 omits the empty row key" "$output" $'\tk\t'
assert_not_contains "C5 omits multiple-letter row keys" "$output" $'\tkly\t'
assert_not_contains "C5 omits letters without a row" "$output" $'\tkx\t'

make_fixture "rules:
  - { from: [k], when_before: { consonants_except: [] }, to: か }"
assert_build_succeeds "C5 empty exclusions are accepted"
assert_line_count "C5 keeps every consonant without exclusions" "$output" $'^か[kt]\tk[kt]\t1$' 2

for invalid in 'consonants_except: k' 'consonants_except: [x]' 'consonants_except: [1]' 'consonants_except: [k], extra: []'; do
    make_fixture "rules:
  - { from: [k], when_before: { $invalid }, to: か }"
    assert_build_fails_with "C5 rejects $invalid" "when_before mapping must contain only consonants_except"
done

make_fixture "rules:
  - { from: [k, t], when_before: { consonants_except: [\$same] }, column: a }"
assert_build_succeeds "C5 expands same separately for each source row"
assert_line_count "C5 k excludes k and uses its own column" "$output" $'^かt\tkt\t1$' 1
assert_line_count "C5 t excludes t and uses its own column" "$output" $'^たk\ttk\t1$' 1
assert_not_contains "C5 omits the k self-pair" "$output" $'\tkk\t'
assert_not_contains "C5 omits the t self-pair" "$output" $'\ttt\t'

# ---------- C6: conditional column replacement ----------

make_fixture "rules:
  - { from: [k, t, x], when_before: [\$convert, t], column: i }"
assert_build_succeeds "C6 column replacement works with both conditions"
assert_line_count "C6 emits the chosen vowel column" "$output" $'^きt\tkt\t1$' 1
assert_contains "C6 uses the chosen vowel column for pending replacement" "$rules" '["k"] = "き"'
assert_not_contains "C6 skips empty columns" "$output" $'\ttt\t'
assert_not_contains "C6 skips pending entries for empty columns" "$rules" '["t"]'
assert_not_contains "C6 skips missing rows" "$output" $'\txt\t'
assert_not_contains "C6 skips pending entries for missing rows" "$rules" '["x"]'

make_fixture "rules:
  - { from: [k], when_before: [t], column: v }"
assert_build_fails_with "C6 rejects unknown columns" "rules.column must be a, i, u, e, or o"

make_fixture "rules:
  - { from: [k], when_before: [t], to: か, column: a }"
assert_build_fails_with "C6 rejects simultaneous to and column" "must specify exactly one of to or column"

# ---------- C7: suffix expansion ----------

make_fixture "rules:
  - { from: [k, t, x], column: i, suffixes: { ya: ゃ, yu: ゅ }, exclude: ['^kyu$'] }"
assert_build_succeeds "C7 expands suffixes using the chosen column"
assert_line_count "C7 consumes the entire suffix" "$output" $'^きゃ\tkya\t1$' 1
assert_not_contains "C7 skips excluded spellings" "$output" $'\tkyu\t'
assert_not_contains "C7 skips empty columns" "$output" $'\ttya\t'
assert_not_contains "C7 skips missing rows" "$output" $'\txya\t'

make_fixture "rules:
  - { from: [ly], to: ゅ, suffixes: { ya: ゃ } }"
assert_build_succeeds "C7 accepts a literal base with suffixes"
assert_line_count "C7 combines literal base and suffix output" "$output" $'^ゅゃ\tlyya\t1$' 1

make_fixture 'rules:
  - { from: [""], column: i, suffixes: { ma: ぃ } }
  - { from: [ly], column: a, suffixes: { "": "" } }'
assert_build_succeeds "C7 accepts empty source and suffix strings"
assert_line_count "C7 can use the vowel row" "$output" $'^いぃ\tma\t1$' 1
assert_line_count "C7 can leave a base unchanged" "$output" $'^ゃ\tly\t1$' 1

make_fixture "rules:
  - { from: [n], to: ぬ, suffixes: { n: '' } }"
assert_build_succeeds "C7 singles override generated suffix rules"
assert_line_count "C7 keeps the single mapping" "$output" $'^ん\tnn\t1$' 1
assert_not_contains "C7 skips the conflicting generated mapping" "$output" $'ぬ\tnn\t'

# ---------- keys: input error contract and completeness ----------

make_fixture "rules: []"
assert_build_succeeds "keys complete declaration builds"
assert_line_count "keys completeness: every key lands in zenkaku_text.lua" "$text" '\[0x[0-9a-f]{4}\] = "' "$declared_keys"
assert_contains "keys sample value" "$text" '[0xffb0] = "0"'

make_fixture_with_keys "$(grep -v 'KP_Equal' <<<"$keys_block")"
assert_build_fails_with "keys missing key" "keys is missing keys"

make_fixture_with_keys "$keys_block"$'\n  KB_Equal: "="'
assert_build_fails_with "keys unknown key" "keys has unknown keys"

make_fixture_with_keys "$(sed 's/^  "1":.*/  "1": ""/' <<<"$keys_block")"
assert_build_fails_with "keys empty value" "must be a nonempty string"

echo "zenkaku build contract tests: $passes passed, $failures failed"
[ "$failures" -eq 0 ]
