#define main rime_behavior_main
#include "harness.c"
#undef main
#include <assert.h>
#include <unistd.h>

static void test_targeted_timing_update(const char* path) {
    const struct ScenarioTiming timings[] = {
        {.name = "first", .ms = 9, .max_event_us = 200, .p95_event_us = 20},
        {.name = "second"},
    };
    g_snapshot_update_target = "first";
    g_deploy_ms = 6;
    char long_row[16600];
    int length = snprintf(long_row, sizeof(long_row), "second%*s4 300 100\r\n", 16500, "");
    assert(length > 16384 && (size_t)length < sizeof(long_row));
    FILE* file = fopen(path, "wb");
    assert(file);
    assert(fprintf(file, "first 1 2 1\n%s_deploy 5", long_row) > 0);
    assert(fclose(file) == 0);

    struct BaselineTiming baseline[3];
    assert(read_timing_baseline(path, timings, 2, baseline));
    struct TimingLines original = {0};
    assert(read_timing_lines(path, &original) == kTimingReadOk);
    update_timing_baseline(path, &original, timings, 2);
    free_string_array(original.rows, original.count);

    struct TimingLines updated = {0};
    assert(read_timing_lines(path, &updated) == kTimingReadOk);
    assert(updated.count == 3);
    assert(strcmp(updated.rows[0], "first 9 200 20\n") == 0);
    assert(strcmp(updated.rows[1], long_row) == 0);
    assert(strcmp(updated.rows[2], "_deploy 5") == 0);
    free_string_array(updated.rows, updated.count);
    assert(read_timing_baseline(path, timings, 2, baseline));

    file = fopen(path, "wb");
    assert(file);
    assert(fputs("second 4", file) >= 0);
    assert(fclose(file) == 0);
    assert(read_timing_lines(path, &original) == kTimingReadOk);
    update_timing_baseline(path, &original, timings, 2);
    free_string_array(original.rows, original.count);
    assert(read_timing_lines(path, &updated) == kTimingReadOk);
    assert(updated.count == 3);
    assert(strcmp(updated.rows[0], "second 4\n") == 0);
    assert(strcmp(updated.rows[1], "first 9 200 20\n") == 0);
    assert(strcmp(updated.rows[2], "_deploy 6\n") == 0);
    free_string_array(updated.rows, updated.count);

    assert(remove(path) == 0);
    struct TimingLines missing = {0};
    assert(read_timing_lines(path, &missing) == kTimingReadMissing);
    update_timing_baseline(path, &missing, timings, 2);
    assert(read_timing_lines(path, &updated) == kTimingReadOk);
    assert(updated.count == 2);
    assert(strcmp(updated.rows[0], "first 9 200 20\n") == 0);
    assert(strcmp(updated.rows[1], "_deploy 6\n") == 0);
    free_string_array(updated.rows, updated.count);
    assert(g_failures == 0);
    g_snapshot_update_target = "";
    g_deploy_ms = 0;
}

static void test_timing_baseline_file(void) {
    const struct ScenarioTiming timings[] = {{.name = "first"}, {.name = "second"}};
    struct BaselineTiming baseline[3];
    const char* temp_dir = getenv("TMPDIR");
    char* path = snapshot_path(temp_dir && *temp_dir ? temp_dir : "/tmp",
                               "rime-timing-baseline", ".XXXXXX");
    int fd = mkstemp(path);
    assert(fd >= 0);
    FILE* fixture = fdopen(fd, "w");
    assert(fixture);
    assert(fputs("second 4 300 100\r\n_deploy 5\nfirst 1 2 1", fixture) >= 0);
    assert(fclose(fixture) == 0);
    assert(read_timing_baseline(path, timings, 2, baseline));
    assert(baseline[0].wall_ms == 1);
    assert(baseline[1].max_event_us == 300);
    assert(baseline[2].wall_ms == 5);

    FILE* diagnostics = tmpfile();
    assert(diagnostics);
    int original_stderr = dup(STDERR_FILENO);
    assert(original_stderr >= 0);
    assert(dup2(fileno(diagnostics), STDERR_FILENO) == STDERR_FILENO);

    static const char* invalid[] = {
        "first 1 2 1\n_deploy 5\n",
        "first 1 2 1\nsecond 4 300 100\n",
        "first 1 2 1\nfirst 1 2 1\nsecond 4 300 100\n_deploy 5\n",
        "first 1 2 1\nsecond 4 300 100\n_deploy 5\n_deploy 5\n",
        "first 1 2 1\nsecond 4 300 100\n_deploy 5\nstale 1 2 1\n",
        "first 1\nsecond 4 300 100\n_deploy 5\n",
    };
    for (size_t i = 0; i < sizeof(invalid) / sizeof(invalid[0]); ++i) {
        fixture = fopen(path, "w");
        assert(fixture);
        assert(fputs(invalid[i], fixture) >= 0);
        assert(fclose(fixture) == 0);
        if (read_timing_baseline(path, timings, 2, baseline)) {
            printf("Unexpectedly accepted timing baseline:\n%s", invalid[i]);
            assert(0);
        }
    }
    static const char binary_fixture[] = "first 1 2 1\nsecond 4 300 100\0junk\n_deploy 5\n";
    fixture = fopen(path, "wb");
    assert(fixture);
    size_t binary_length = sizeof(binary_fixture) - 1;
    assert(fwrite(binary_fixture, 1, binary_length, fixture) == binary_length);
    assert(fclose(fixture) == 0);
    assert(!read_timing_baseline(path, timings, 2, baseline));
    struct TimingLines original = {0};
    assert(read_timing_lines(path, &original) == kTimingReadError);
    assert(remove(path) == 0);
    assert(!read_timing_baseline(path, timings, 2, baseline));
    test_targeted_timing_update(path);
    assert(remove(path) == 0);
    free(path);

    assert(fflush(stderr) == 0);
    assert(dup2(original_stderr, STDERR_FILENO) == STDERR_FILENO);
    assert(close(original_stderr) == 0);
    assert(fclose(diagnostics) == 0);
}

int main(void) {
    char display[256];
    unsigned long selected;
    assert(snapshot_display("1;6:感じ", display, sizeof(display), &selected));
    assert(strcmp(display, "感じ") == 0 && selected == 1);
    assert(snapshot_display("2;9:今日は6:商工", display, sizeof(display), &selected));
    assert(strcmp(display, "[今日は, 商工]") == 0 && selected == 2);
    assert(!snapshot_display("1;4:[a,b]", display, sizeof(display), &selected));
    assert(snapshot_display("1;5:[a,b]", display, sizeof(display), &selected));
    assert(strcmp(display, "\"[a,b]\"") == 0);
    assert(snapshot_display("1;3:a,b3:a\"b", display, sizeof(display), &selected));
    assert(strcmp(display, "[\"a,b\", \"a\\\"b\"]") == 0);
    assert(snapshot_display("1;4:🍛3:a:b", display, sizeof(display), &selected));
    assert(strcmp(display, "[🍛, a:b]") == 0);
    assert(snapshot_display("1;2:124:null4:true", display, sizeof(display), &selected));
    assert(strcmp(display, "[\"12\", \"null\", \"true\"]") == 0);
    assert(snapshot_display("1;2: a", display, sizeof(display), &selected));
    assert(strcmp(display, "\" a\"") == 0);

    RIME_STRUCT(RimeContext, context);
    context.composition.preedit = "今日はしょうこう";
    context.commit_text_preview = "not used to infer clause text";
    RimeCandidate candidates[] = {{.text = "商工"}, {.text = "昇降"}, {.text = "消耗"}};
    context.menu.num_candidates = 3;
    context.menu.candidates = candidates;
    context.menu.highlighted_candidate_index = 0;
    begin_scenario("ordinary_conversion");
    record_context(&context, "2;9:今日は6:商工");
    assert(g_line_count == 4);
    assert(strcmp(g_lines[2], "    display: [今日は, 商工]") == 0);
    assert(strcmp(g_lines[3], "    candidates: [商工, 昇降, 消耗]") == 0);
    record_context(&context, "1;9:今日は6:商工");
    assert(g_line_count == 6);
    assert(strcmp(g_lines[4], g_lines[2]) == 0);
    assert(strcmp(g_lines[5], g_lines[3]) == 0);
    begin_scenario("bunsetsu_selection_and_preview");
    record_context(&context, "2;9:今日は6:商工");
    assert(strcmp(g_lines[g_line_count - 3], "    display: [今日は, 商工]") == 0);
    assert(strcmp(g_lines[g_line_count - 2], "    selected_clause: 2") == 0);
    assert(strcmp(g_lines[g_line_count - 1], "    candidates: [商工, 昇降, 消耗]") == 0);

    context.menu.num_candidates = 0;
    record_context(&context, "1;9:今日は6:商工");
    assert(strcmp(g_lines[g_line_count - 2], "    display: [今日は, 商工]") == 0);
    assert(strcmp(g_lines[g_line_count - 1], "    selected_clause: 1") == 0);
    record_context(&context, "2;9:今日は6:商工");
    assert(strcmp(g_lines[g_line_count - 2], "    display: [今日は, 商工]") == 0);
    assert(strcmp(g_lines[g_line_count - 1], "    selected_clause: 2") == 0);
    context.composition.preedit = "かんじ";
    context.commit_text_preview = "かんじ";
    size_t before_cancelled = g_line_count;
    record_context(&context, "");
    assert(g_line_count == before_cancelled + 1);
    assert(strcmp(g_lines[g_line_count - 1], "    display: かんじ") == 0);
    context.commit_text_preview = NULL;
    record_context(&context, "");
    assert(strcmp(g_lines[g_line_count - 1], "    display: かんじ") == 0);
    record_context(&context, "1;6:感じ");
    assert(strcmp(g_lines[g_line_count - 2], "    display: 感じ") == 0);
    assert(strcmp(g_lines[g_line_count - 1], "    selected_clause: 1") == 0);
    context.composition.preedit = "";
    context.commit_text_preview = "";
    size_t before_empty = g_line_count;
    record_context(&context, "");
    assert(g_line_count == before_empty);

    char scalar[512];
    assert(strcmp(yaml_scalar(scalar, sizeof(scalar), "a\"\nb", False), "\"a\\\"\\nb\"") == 0);
    assert(strcmp(yaml_scalar(scalar, sizeof(scalar), "a[0]", True), "\"a[0]\"") == 0);
    assert(strcmp(yaml_scalar(scalar, sizeof(scalar), "kanji{SPACE}", False), "kanji{SPACE}") == 0);
    static const char* invalid[] = {
        "", "0;6:感じ", "2;6:感じ", "3;9:今日は6:商工", "-1;6:感じ", "1.5;6:感じ",
        "999999999999999999999999;6:感じ", "1;", "1;0:", "1;6:", "1;-6:感じ",
        "1;6感じ", "1;6:感じ,", "1;5:感じ", "1;7:感じ", "1;1:\x80",
        "1;999999999999999999999999:感じ",
    };
    for (size_t i = 0; i < sizeof(invalid) / sizeof(invalid[0]); ++i)
        assert(!snapshot_display(invalid[i], display, sizeof(display), &selected));
    assert(!snapshot_display("1;6:感じ", display, 2, &selected));
    assert(!snapshot_display("2;9:今日は6:商工", display, 10, &selected));
    begin_scenario("named_steps");
    append_input("kyouhashoukou");
    record_key(kRight, 0, "次の文節への移動");
    assert(strcmp(g_lines[g_line_count - 2], "  - name: 次の文節への移動") == 0);
    assert(strcmp(g_lines[g_line_count - 1], "    input: kyouhashoukou{RIGHT}") == 0);
    record_key(kRight, 0, "右端での移動停止");
    assert(strcmp(g_lines[g_line_count - 2], "  - name: 右端での移動停止") == 0);
    assert(strcmp(g_lines[g_line_count - 1], "    input: kyouhashoukou{RIGHT}{RIGHT}") == 0);
    record_key(kLeft, 0, "引用: \"名前\"");
    assert(strcmp(g_lines[g_line_count - 2], "  - name: \"引用: \\\"名前\\\"\"") == 0);
    size_t before_unnamed = g_line_count;
    record_key(kLeft, 0, NULL);
    assert(g_line_count == before_unnamed + 1);
    assert(strcmp(g_lines[g_line_count - 1], "  - input: kyouhashoukou{RIGHT}{RIGHT}{LEFT}{LEFT}") == 0);
    free_lines();

    long event_values[] = {5, 1, 10, 2, 3};
    long max_us = 0;
    long p95_us = 0;
    event_stats(event_values, 5, &max_us, &p95_us);
    assert(max_us == 10 && p95_us == 10);
    long ranks[20];
    for (int i = 0; i < 20; ++i) ranks[i] = i + 1;
    event_stats(ranks, 20, &max_us, &p95_us);
    assert(max_us == 20 && p95_us == 19);
    event_stats(NULL, 0, &max_us, &p95_us);
    assert(max_us == 0 && p95_us == 0);

    struct BaselineTiming timing_row;
    assert(parse_timing_row("scenario 123 4500 700", &timing_row));
    assert(strcmp(timing_row.name, "scenario") == 0);
    assert(timing_row.wall_ms == 123);
    assert(timing_row.max_event_us == 4500 && timing_row.p95_event_us == 700);
    assert(parse_timing_row("no_events 0 0 0", &timing_row));
    assert(parse_timing_row("_deploy 42000", &timing_row));
    assert(strcmp(timing_row.name, "_deploy") == 0 && timing_row.wall_ms == 42000);
    assert(!parse_timing_row("scenario 123", &timing_row));
    assert(!parse_timing_row("_deploy 1 2 1", &timing_row));
    assert(!parse_timing_row("scenario", &timing_row));
    assert(!parse_timing_row("", &timing_row));
    assert(!parse_timing_row("scenario 100 200", &timing_row));
    assert(!parse_timing_row("scenario 100 200 100 junk", &timing_row));
    assert(!parse_timing_row("scenario -1 2 1", &timing_row));
    assert(!parse_timing_row("scenario 1 -2 1", &timing_row));
    assert(!parse_timing_row("scenario 1 2 -1", &timing_row));
    assert(!parse_timing_row("scenario 1 2 3", &timing_row));
    assert(!parse_timing_row("_deploy NaN", &timing_row));
    assert(!parse_timing_row("_deploy 9999999999999999999999999999", &timing_row));
    test_timing_baseline_file();

    puts("snapshot and timing format tests passed");
    return 0;
}
