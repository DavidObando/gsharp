// <copyright file="Adr0208NarrowingCorpusTests.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Compiler.Tests.Emit

import GSharp.Compiler
import System
import System.Collections.Generic
import System.Diagnostics
import System.IO
import System.Linq
import System.Text
import System.Text.RegularExpressions
import Xunit

/// ADR-0208 section 19, PR 1: the regression corpus. One row for each probe of
/// the section 4 table. Each row pins the result of the current narrowing
/// passes, so PR 2 changes a row on purpose or not at all.
/// @remarks A row records the exact diagnostics (id, line and column, the
/// shared GS9100 note excluded). A program that compiles is verified with
/// ILVerify and run. Its output, or its `NullReferenceException`, is the
/// result. The soundness rows (cA, d1, d1b, d3, d3b, d4, d4b, f2, f3, f5, g2)
/// pinned run-time crashes (bugs #5168, #5170 and #5171). Each fix flipped its
/// rows in the same change, and they now record GS0158.
/// Each row names the row of ADR-0208 section 16 that changes it, if any.
/// PR 2, slice 2a flipped e7 (Run2), e8, e10, e21, f1, f6 and g4 (rows R1, R3,
/// R5) and added h1 to h7, i1, i2, j1, k1, k2, l1, l2, m1, n1, o1, o2 and o3 (issue #5206, amendment A1). They now
/// record the new result. Rows R2 and R4 consume the normal branch exit states.
open class Adr0208NarrowingCorpusTests {
    @Theory
    @InlineData("{ callback = erased }")
    @InlineData("{ { callback = erased } }")
    func ComposedErasedCallableCopy_PreservesItsExternalProof(block string) {
        let source = `import System
func External() { }
func Run() int32 {
    var s string? = "safe"
    let clear = func() { s = nil }
    let external Action = External
    let erased object? = external
    var callback object? = nil
    if s == nil { return 0 }
    __BLOCK__
    cast[Action](callback)()
    return s.Length
}
func Main() { Console.WriteLine(Run()) }`.Replace("__BLOCK__", block, StringComparison.Ordinal)
        EveryProbe_KeepsItsRecordedResult("r5130_erased_copy", source, "", "run", "4", "R12")
    }

    @Fact
    func ComposedScalarAssignment_InvalidatesAnErasedCallableAlias() {
        let source = `import System
func External() { }
func Run() int32 {
    var s string? = "safe"
    let clear = func() { s = nil }
    let external Action = External
    var callback object? = external
    if s == nil { return 0 }
    {
        {
            callback = nil
        }
    }
    cast[Action](callback)()
    return s.Length
}
func Main() { }`
        EveryProbe_KeepsItsRecordedResult("r5130_composed_alias", source, "GS0158@15:14", "reject", "", "R12")
    }

    @Theory
    @InlineData("return -1")
    @InlineData("continue")
    @InlineData("break")
    @InlineData("throw Exception()")
    @InlineData("goto Done")
    func NullConditionalBooleanExitGuard_ProvesTheReceiver(exit string) {
        let source = `import System
import System.Collections.Generic
func Run(value Type?) int32 {
    try {
        for var i = 0; i < 1; i++ {
            if value?.IsInterface != true { __EXIT__ }
            let interfaces = List[Type]{value}
            return interfaces.Count
        }
        Done:
        return -1
    } catch { return -1 }
}
func Main() {
    Console.WriteLine(Run(nil))
    Console.WriteLine(Run(typeof(string)))
    Console.WriteLine(Run(typeof(IDisposable)))
}`.Replace("__EXIT__", exit, StringComparison.Ordinal)
        EveryProbe_KeepsItsRecordedResult("r5849_exit", source, "", "run", "-1|-1|1", "R9")
    }

    @Theory
    @InlineData("")
    @InlineData("if value?.IsInterface == false { return }")
    func NullConditionalBooleanExitGuard_DoesNotProveTheNilFallthrough(guardText string) {
        let source = `import System
import System.Collections.Generic
func Run(value Type?) {
    __GUARD__
    let interfaces = List[Type]{value}
}
func Main() { }`.Replace("__GUARD__", guardText, StringComparison.Ordinal)
        EveryProbe_KeepsItsRecordedResult("r5849_nil", source, "GS0155@5:33", "reject", "", "R9")
    }

    @Theory
    @InlineData("value?.IsInterface == true", "-1|-1|1")
    @InlineData("true == value?.IsInterface", "-1|-1|1")
    @InlineData("value?.IsInterface == false", "-1|1|-1")
    @InlineData("!(value?.IsInterface != true)", "-1|-1|1")
    func NullConditionalBooleanEquality_ProvesTheReceiverInExpressions(condition string, expected string) {
        let source = `import System
import System.Collections.Generic
func Run(value Type?) int32 {
    return if __CONDITION__ {
        List[Type]{value}.Count
    } else { -1 }
}
func Main() {
    Console.WriteLine(Run(nil))
    Console.WriteLine(Run(typeof(string)))
    Console.WriteLine(Run(typeof(IDisposable)))
}`.Replace("__CONDITION__", condition, StringComparison.Ordinal)
        EveryProbe_KeepsItsRecordedResult("r5849_expression", source, "", "run", expected, "R9")
    }

    @Fact
    func NullConditionalBooleanGetter_CannotProveAReceiverItReassigns() {
        let source = `import System
import System.Collections.Generic
class Flag {
    shared { var Clear (() -> void)? }
    prop Ready bool {
        get {
            Clear?()
            return true
        }
    }
}
func Run() {
    var value Flag? = Flag()
    Flag.Clear = func() { value = nil }
    if value?.Ready != true { return }
    let flags = List[Flag]{value}
}
func Main() { }`
        EveryProbe_KeepsItsRecordedResult("r5849_getter_write", source, "GS0155@16:28", "reject", "", "R15")
    }

    /// Compiles one probe, checks its diagnostics, and for a program that
    /// compiles verifies and runs it.
    /// @param name The probe name from the ADR section 4 table.
    /// @param source The probe source.
    /// @param expectedDiagnostics The diagnostics as `ID@line:column`, in order.
    /// @param kind `reject` (no output), `run` (verify, run, compare stdout) or `nre` (run, expect the crash).
    /// @param expectedOutput The stdout lines joined by `|` for kind `run`.
    /// @param flipsInPr2 The ADR row that changes this result later, or empty.
    @Theory
    @MemberData("Rows")
    func EveryProbe_KeepsItsRecordedResult(
        name string,
        source string,
        expectedDiagnostics string,
        kind string,
        expectedOutput string,
        flipsInPr2 string
    ) {
        let tempDir = Directory.CreateTempSubdirectory("gs_adr0208_").FullName
        try {
            let srcPath = Path.Combine(tempDir, name + ".gs")
            let outPath = Path.Combine(tempDir, name + ".dll")
            File.WriteAllText(srcPath, source)
            let args = List[string]{"/out:" + outPath, "/target:exe", "/targetframework:net10.0", "/nowarn:GS9100"}
            for reference in TrustedPlatformAssemblies() {
                args.Add("/reference:" + reference)
            }
            args.Add(srcPath)
            using let compileOut = StringWriter()
            using let compileErr = StringWriter()
            let prevOut = Console.Out
            let prevErr = Console.Error
            Console.SetOut(compileOut)
            Console.SetError(compileErr)
            try {
                Program.Main(args.ToArray())
            } finally {
                Console.SetOut(prevOut)
                Console.SetError(prevErr)
            }
            let log = compileOut.ToString() + compileErr.ToString()
            let actualDiagnostics = string.Join(
                " ",
                Regex
                    .Matches(log, `\((\d+),(\d+),\d+,\d+\): (?:error|warning) (GS\d+)`)
                    .Select((m Match) -> m.Groups[3].Value + "@" + m.Groups[1].Value + ":" + m.Groups[2].Value)
                    .Where((d string) -> !d.StartsWith("GS9100", StringComparison.Ordinal))
            )
            Assert.True(
                expectedDiagnostics == actualDiagnostics,
                "${name}: diagnostics changed (ADR-0208 row: ${flipsInPr2}). Log:\n${log}"
            )
            if kind == "reject" {
                Assert.False(File.Exists(outPath), "${name} must not compile. Log:\n${log}")
                return
            }
            Assert.True(File.Exists(outPath), "${name} must compile. Log:\n${log}")
            IlVerifier.Verify(outPath)
            let (exit, stdout, stderr) = RunDotnet(outPath)
            if kind == "nre" {
                Assert.True(exit != 0, "${name} must crash at run time (bug #5168/#5170/#5171). Stdout:\n${stdout}")
                Assert.Contains("NullReferenceException", stderr, StringComparison.Ordinal)
                return
            }
            Assert.True(exit == 0, "${name} must run to completion. Exit ${exit}:\n${stderr}")
            let lines = stdout
                .Split('\n')
                .Select((line string) -> line.TrimEnd('\r'))
                .Where((line string) -> line.Length > 0)
            Assert.Equal(expectedOutput, string.Join("|", lines))
        } finally {
            Directory.Delete(tempDir, recursive: true)
        }
    }

    /// The corpus must keep one row for each probe of the ADR table.
    @Fact
    func Corpus_HasOneRowPerProbe() {
        let names = Rows()
            .Select((row []object) -> cast[string](row[0]))
            .OrderBy((n string) -> n, StringComparer.Ordinal)
            .ToArray()
        Assert.Equal(names.Length, names.Distinct().Count())
        Assert.Equal(
            []string{
                "a01_5629_switch_case_equals_removes_the_fact_in_its_body_R19",
                "a02_5629_switch_expression_arm_equals_removes_the_fact_R19",
                "a03_5629_default_before_a_case_sees_the_case_test_R19",
                "a04_5629_earlier_case_test_reaches_a_later_case_body_R19",
                "a05_5629_int_constant_case_on_int32_keeps_the_fact_R19",
                "a06_5629_loop_continue_in_a_case_after_a_user_equals_R19",
                "a07_5629_loop_write_before_continue_in_a_case",
                "a08_5629_loop_write_before_continue_in_a_try",
                "a09_5629_loop_continue_in_an_int_case_keeps_the_fact_R19",
                "a10_5629_switch_case_property_pattern_getter_removes_the_fact_R14",
                "a11_5629_case_body_call_is_not_part_of_the_test_R18",
                "a12_5629_arm_result_call_is_not_part_of_the_test_R18",
                "a13_5629_tests_after_a_default_do_not_reach_earlier_cases_R19",
                "a14_5629_tests_after_a_default_do_not_reach_earlier_arms_R19",
                "a15_5629_continue_in_do_while_false_is_no_back_edge",
                "a16_5629_case_value_after_a_default_sees_the_tests_before_it_R19",
                "a17_5629_arm_value_after_a_default_sees_the_tests_before_it_R19",
                "a18_5629_default_fallthrough_carries_the_later_tests_R19",
                "a19_5629_guard_effects_reach_a_later_case_value_R18",
                "a20_5629_guard_effects_reach_a_later_arm_value_R18",
                "a21_5629_case_test_that_clears_the_discriminant_narrows_nothing_R18",
                "a22_5629_statements_after_a_hidden_continue_are_not_on_the_back_edge",
                "a23_5629_continue_under_a_false_guard_is_no_back_edge",
                "a24_5629_guard_effects_reach_the_pattern_proof_of_the_case_body_R18",
                "a25_5629_guard_effects_reach_the_pattern_proof_of_the_arm_result_R18",
                "a26_5629_continue_in_a_guard_block_reaches_the_back_edge",
                "a27_5629_earlier_guard_effects_make_a_later_case_proof_stale_R18",
                "a28_5629_earlier_guard_effects_make_a_later_arm_proof_stale_R18",
                "a29_5629_alias_replaced_in_a_guard_is_not_external_for_later_cases",
                "a30_5629_alias_replaced_in_a_guard_is_not_external_for_later_arms",
                "a31_5629_alias_replaced_in_a_pattern_is_not_external_for_later_cases",
                "a32_5629_an_arm_that_leaves_the_loop_adds_nothing_to_a_hidden_back_edge",
                "a33_5629_an_arm_that_falls_through_to_a_hidden_continue_is_on_the_back_edge",
                "a34_5629_a_later_guard_block_before_a_default_does_not_reach_an_earlier_case",
                "a35_5629_a_later_guard_block_before_a_default_does_not_reach_an_earlier_arm",
                "a36_5629_a_guard_block_before_a_default_reaches_the_cases_after_it",
                "b01_5317_loop_constant_pattern_equals_removes_a_nullable_value_fact_R19",
                "b02_5317_loop_switch_case_equals_removes_a_nullable_value_fact_R19",
                "b03_5317_loop_named_constant_pattern_equals_removes_a_nullable_value_fact_R19",
                "b04_5317_loop_switch_case_on_a_pattern_variable_calls_equals_R19",
                "b05_5317_loop_switch_case_on_an_entry_scope_local_calls_equals_R19",
                "b06_5317_nested_loop_switch_case_on_an_enclosing_pattern_variable_calls_equals_R19",
                "b07_5317_loop_continue_in_an_int_case_keeps_a_global_fact_R19",
                "c1_catch_return_finally",
                "c3a_goto_inside",
                "c3b_goto_cycle",
                "c5_alias_reassigned_in_loop",
                "c6_callable_argument",
                "c7_ref_param_callback",
                "c8_member_hiding_loop",
                "c8b_member_hiding_loop_ctor",
                "cA_filter_write",
                "cB_local_function_captures",
                "cC_finally_restores_on_jump",
                "d01_5461_closure_stored_in_an_external_function_value_in_a_for_loop_kills_its_alias",
                "d02_5461_closure_stored_in_an_external_function_value_in_a_while_loop_kills_its_alias",
                "d03_5461_closure_stored_in_an_external_function_value_in_a_bare_for_kills_its_alias",
                "d04_5461_closure_stored_in_an_external_function_value_in_a_do_while_loop_kills_its_alias",
                "d05_5461_function_value_that_the_loop_does_not_assign_stays_external",
                "d06_5461_named_function_stored_in_a_function_value_in_a_loop_kills_its_alias",
                "d1_enclosing_filter_before_finally",
                "d1b_enclosing_filter_order",
                "d2_shadowed_type_name",
                "d3_global_written_by_callee",
                "d3b_global_straight_line",
                "d4_ref_local_alias",
                "d4b_ref_local_straight_line",
                "d5_strengthened_fact_join",
                "d6_nonCompleting_finally",
                "e10_nested_block_lift",
                "e11_bang_narrows",
                "e12_loop_in_if_branch",
                "e13_loop_while_cond",
                "e14_closure_var",
                "e15_backward_goto",
                "e16_shadow_in_loop",
                "e17_assign_in_exiting_branch",
                "e18_backward_goto_nowrite",
                "e19_try_in_branch_and_finally",
                "e1_ifjoin",
                "e20_global_let_narrows",
                "e21_predicate_memberpath_lift",
                "e2_loop_exitwrite",
                "e2b_loop_read_before_exitwrite",
                "e3_loop_nonnull_reassign",
                "e4_loop_nullable_reassign",
                "e5_goto_disables_join",
                "e6_catch_sees_pretry",
                "e7_memberpath_earlyexit",
                "e8_else_exit",
                "e9_switch_assign_join",
                "f1_dog_cat_join",
                "f2_ref_element_alias",
                "f3_replacement_exception_filter",
                "f4_nullable_construction_boxes_nil",
                "f5_iterator_assigns_global",
                "f6_else_exit_hidden_member",
                "g1_three_predecessor_goto",
                "g1_with_break",
                "g2_ref_param_aliases_element",
                "g3_switch_failed_guard",
                "g4_overload_ambiguity_after_join",
                "g5_yield_after_guard",
                "h10_tuple_by_ref_parameter_overlaps_element",
                "h11_enclosing_type_argument_by_ref_parameters_overlap",
                "h12_conditional_out_argument_of_imported_call",
                "h13_indexer_setter_clears_aliased_member",
                "h14_null_conditional_receiver_repeats_ref_argument",
                "h15_ref_local_alias_repeats_ref_argument",
                "h16_ref_local_alias_passed_twice",
                "h17_conditional_ref_argument_of_imported_call",
                "h1_assign_in_exiting_branch_new_fact",
                "h1_by_ref_param_survives_calls",
                "h2_call_in_exiting_branch_member_path",
                "h2_limitation_call_with_container_operand",
                "h3_call_in_condition_before_fact",
                "h3_limitation_call_writes_global",
                "h3b_unknown_call_in_condition_before_fact",
                "h4_call_in_then_branch_member_path",
                "h4_same_variable_two_ref_arguments",
                "h5_generic_by_ref_parameters_may_overlap",
                "h5_strengthening_gain",
                "h6_call_in_condition_kills_entry_member_path",
                "h6_null_assertion_repeats_ref_argument",
                "h7_conditional_address_repeats_ref_argument",
                "h7_getter_in_exiting_branch_kills_member_path",
                "h8_nested_annotation_by_ref_parameters_overlap",
                "h9_nested_type_parameter_by_ref_parameters_overlap",
                "i1_5206_type_test_against_unrelated_interface",
                "i2_5206_goto_join_keeps_declared_type",
                "j1_else_if_chain_nary_join",
                "k1_legacy_lift_keeps_the_stronger_join",
                "k2_header_write_before_branch_read",
                "l1_condition_call_kills_alias_fact",
                "l2_condition_call_kills_member_path_on_alias",
                "m01_5318_backward_goto_nonnull_variable_reassignment_R8a",
                "m02_5671_closure_stored_in_an_external_function_value_in_a_backward_goto_span_kills_its_alias",
                "m03_5671_function_value_that_the_backward_goto_span_does_not_assign_stays_external",
                "m04_5671_named_function_stored_in_a_function_value_in_a_backward_goto_span_kills_its_alias",
                "m05_5671_closure_stored_in_an_external_function_value_after_a_loop_before_backward_goto_into_loop_kills_its_alias",
                "m06_5301_member_path_and_guard_let_lifts_survive_unrelated_goto_R6",
                "m07_5301_goto_into_if_branch_after_assignment_does_not_lift_R6",
                "m08_5301_goto_into_else_branch_of_early_exit_guard_does_not_lift_R6",
                "m09_5301_goto_into_switch_arm_in_if_branch_does_not_lift_R6",
                "m10_5301_goto_after_defer_in_if_branch_does_not_lift_R6",
                "m11_5301_goto_into_early_exit_condition_does_not_lift_R6",
                "m12_5301_goto_into_if_join_condition_does_not_lift_R6",
                "m13_5301_nested_finally_with_break_establishes_narrowing_for_outer_goto_R6",
                "m14_5301_goto_into_condition_after_callable_alias_assignment_does_not_lift_R6",
                "m15_5301_goto_into_switch_after_callable_alias_assignment_does_not_lift_R6",
                "m16_5301_goto_into_try_after_callable_alias_assignment_does_not_lift_R6",
                "m17_5301_goto_to_labeled_if_after_callable_alias_assignment_does_not_lift_R6",
                "m18_5301_goto_into_if_condition_after_return_in_branch_does_not_lift_R6",
                "m19_5301_dead_block_bodied_arrow_lambda_label_does_not_leak_reachability_R6",
                "m1_unrelated_interface_refinement",
                "n10_5130_nil_recheck_keeps_stronger_fact",
                "n11_5130_internal_if_let_labels_keep_normal_exits",
                "n12_5130_expression_label_does_not_restore_entry",
                "n1_boxed_value_type_test",
                "n2_5130_sibling_type_refinement",
                "n3_5130_nullable_widening_unbraced_call",
                "n4_5130_nullable_widening_switch_prefix",
                "n5_5130_nullable_widening_switch_cleanup",
                "n6_5130_labeled_branch_entry",
                "n7_5130_else_if_caller_owned_condition",
                "n8_5130_noop_finally_keeps_stronger_fact",
                "n9_5130_finally_discharges_nullable_widening",
                "o1_callback_after_test_replaces_root",
                "o2_callback_in_or_arm_replaces_root",
                "o3_callback_in_else_if_replaces_root",
                "o4_stored_callback_run_by_named_function",
                "o5_callback_literal_passed_to_named_function",
                "o6_callback_run_through_another_callback",
                "o7_root_never_assigned_by_a_closure_keeps_the_fact",
                "out-alias_out_ref_alias",
                "p10_5237_clr_constructor_enumerates_an_escaped_closure",
                "p11_5237_type_parameter_construction_runs_a_constructor",
                "p12_5237_function_pointer_call_runs_an_escaped_closure",
                "p13_5237_interpolation_calls_to_string",
                "p14_5237_condition_out_write_then_escaped_closure",
                "p15_5237_condition_out_write_then_test_keeps_the_fact",
                "p16_5237_condition_call_reads_the_root_after_the_test",
                "p17_5237_assignment_after_the_call_keeps_its_own_fact",
                "p1_5237_escaped_closure_run_by_declared_function",
                "p2_5237_loop_form_escaped_closure",
                "p3_5237_root_no_closure_assigns_keeps_the_fact",
                "p4_5237_base_class_call",
                "p5_5237_imported_call_runs_registered_callback",
                "p6_5237_ref_local_alias_of_closure_assigned_local",
                "p7_5237_iterator_runs_escaped_closure",
                "p8_5237_call_replaces_a_closure_assigned_callable",
                "p9_5237_explicit_invoke_of_an_external_callback_keeps_the_fact",
                "q10_intra_try_backward_goto",
                "q11_backward_goto_into_loop",
                "q12_exit_gain",
                "q13_exit_gain_bang",
                "q14_enclosing_filter_reenters_loop",
                "q14b_filter_write_reenters_loop_retested",
                "q1_5456_closure_own_local_survives_unknown_callable",
                "q1_goto_hidden_member",
                "q2_5456_nested_closure_assigns_enclosing_closure_local",
                "q2_goto_gs0536",
                "q3_5456_closure_own_local_in_nested_block_survives_unknown_callable",
                "q3_loop_escaped_closure",
                "q4_5456_initializer_write_names_the_enclosing_variable",
                "q4_shadow_let_in_loop",
                "q5_5456_do_condition_is_outside_the_body_declaration",
                "q5a_source_getter_in_loop",
                "q5b_imported_getter_in_loop",
                "q5c_imported_getter_closure_root",
                "q5d_hidden_field_getter",
                "q6_forward_goto_into_loop",
                "q7_while_exit_state",
                "q8_do_while",
                "q9_loop_in_goto_span",
                "r10_5483_static_block_declared_after_the_use",
                "r1_5482_ref_alias_of_closure_replaced_callable",
                "r1_5483_static_block_only_construction",
                "r2_5482_condition_call_replaces_the_aliased_callable",
                "r2_5483_static_block_call_syntax",
                "r3_5482_two_level_ref_alias_chain",
                "r3_5483_static_block_in_base_class",
                "r4_5482_ref_alias_without_a_call_keeps_the_fact",
                "r4_5483_static_block_of_generic_definition",
                "r5_5482_filter_runs_a_closure_that_replaces_the_aliased_callable",
                "r5_5483_static_block_of_value_type_literal_is_initobj",
                "r6_5482_plain_alias_keeps_the_fact_across_a_call",
                "r6_5483_static_block_runs_a_mutable_global_writer",
                "r7_5482_condition_call_replaces_the_aliased_callable_inside_the_body",
                "r7_5483_shared_field_initializer_only_keeps_the_fact",
                "r8_5483_type_without_initializers_keeps_the_fact",
                "r9_5483_static_block_type_not_constructed_keeps_the_fact",
                "s01_5504_issue_field_read_R11",
                "s01_5504_issue_field_read_R15",
                "s02_5504_field_write_R11",
                "s02_5504_field_write_R15",
                "s03_5504_field_increment_R15",
                "s04_5504_auto_property_read_R11",
                "s04_5504_auto_property_read_R15",
                "s05_5504_auto_property_write_R15",
                "s06_5504_static_method_call_R15",
                "s07_5504_const_read_R15",
                "s08_5504_derived_reads_base_field_R11",
                "s08_5504_derived_reads_base_field_R15",
                "s09_5504_derived_own_field_base_has_block_R11",
                "s09_5504_derived_own_field_base_has_block_R15",
                "s10_5504_generic_field_read_R15",
                "s11_5504_field_initializer_only_literal_R11",
                "s11_5504_field_initializer_only_literal_R15",
                "s12_5504_field_initializer_only_call_R11",
                "s12_5504_field_initializer_only_call_R15",
                "s13_5504_struct_field_read_R11",
                "s13_5504_struct_field_read_R15",
                "s14_5504_nested_inner_has_block_R11",
                "s14_5504_nested_inner_has_block_R15",
                "s15_5504_nested_outer_has_block_only_R15",
                "s16_5504_enum_member_R15",
                "s17_5504_no_block_anywhere_R15",
                "s18_5504_unrelated_type_with_block_R15",
                "s19_5504_field_read_inside_condition_R15",
                "s20_5504_field_read_in_loop_R15",
                "s21_5504_static_event_subscription_R11",
                "s21_5504_static_event_subscription_R15",
                "s22_5504_derived_reads_base_property_R11",
                "s22_5504_derived_reads_base_property_R15",
                "s23_5504_derived_writes_base_field_R15",
                "s24_5504_derived_subscribes_base_event_R11",
                "s24_5504_derived_subscribes_base_event_R15",
                "s25_5504_derived_hides_base_field_R11",
                "s25_5504_derived_hides_base_field_R15",
                "s26_5504_generic_derived_reads_generic_base_field_R11",
                "s26_5504_generic_derived_reads_generic_base_field_R15",
                "s27_5504_field_initializer_only_call_constructed_R11",
                "s27_5504_field_initializer_only_call_constructed_R15",
                "t01_5231_lazy_value_kills_a_by_reference_parameter_R16",
                "t02_5231_lazy_value_kills_a_member_path_R16",
                "t03_5231_string_length_keeps_a_member_path_R16",
                "t04_5231_list_count_keeps_a_by_reference_parameter_R16",
                "t05_5231_string_builder_length_keeps_a_closure_assigned_local_R16",
                "t06_5231_lazy_value_runs_an_escaped_closure_R16",
                "t07_5231_lazy_value_in_a_condition_R16",
                "t08_5231_lazy_value_in_a_loop_R16",
                "t09_5231_string_length_in_a_loop_R16_loop_is_stricter",
                "t10_5231_interface_count_kills_R16",
                "t11_5231_static_getter_kills_R16",
                "t12_5231_lazy_value_in_a_property_pattern_R16",
                "t13_5231_string_length_in_a_property_pattern_R16",
                "u01_5532_observable_collection_indexer_set_kills_a_closure_assigned_local_R17",
                "u02_5532_list_indexer_set_keeps_a_closure_assigned_local_R17",
                "u04_5532_dictionary_indexer_get_runs_the_key_code_R17",
                "u05_5532_string_indexer_keeps_a_closure_assigned_local_R17",
                "u06_5532_string_builder_length_set_keeps_a_closure_assigned_local_R17",
                "u07_5532_string_builder_capacity_set_kills_R17",
                "u08_5532_indexer_set_in_a_loop_R17",
                "u09_5532_span_indexer_write_goes_through_the_ref_getter_R17",
                "u10_5532_erased_generic_list_indexer_goes_through_the_interface_R17",
                "u11_5532_generic_span_read_keeps_the_fact_R17",
                "u12_5532_generic_list_write_keeps_the_fact_R17",
                "u13_5532_list_indexer_get_keeps_a_closure_assigned_local_R17",
                "v01_5520_static_field_read_member_path",
                "v02_5520_static_field_read_by_reference_parameter",
                "v03_5520_literal_only_type_keeps_member_path",
                "v04_5520_literal_only_type_keeps_by_reference_parameter",
                "v05_5520_const_read_keeps_member_path",
                "v06_5520_construction_keeps_member_path",
                "v07_5520_instance_member_read_keeps_member_path",
                "v08_5520_static_property_read",
                "v09_5520_static_field_write",
                "v10_5520_static_event_subscription",
                "v11_5520_literal_field_of_a_type_with_a_call_initializer",
                "v12_5520_struct_static_field_read",
                "v13_5520_generic_static_field_read",
                "v14_5520_derived_reads_base_field",
                "v15_5520_derived_initializer_does_not_count_for_a_base_member",
                "v16_5520_static_method_reads_own_field",
                "v17_5520_instance_method_reads_static_field",
                "v18_5520_static_field_read_in_a_loop",
                "v19_5520_type_without_initializers_keeps_member_path",
                "v20_5520_plain_local_keeps_the_fact_across_a_static_read",
                "v21_5520_static_read_in_a_function_literal_that_is_not_run_keeps_the_fact",
                "v22_5520_literal_initializer_through_a_user_defined_conversion",
                "v23_5520_nil_initializer_through_a_user_defined_conversion",
                "v24_5520_nil_initializer_of_an_optional_value_type_keeps_the_fact",
                "v25_5520_literal_under_an_extension_unary_operator",
                "v26_5520_int32_min_value_literal_keeps_the_fact",
                "v27_5520_negated_char_literal_keeps_the_fact",
                "w01_5534_call_in_a_condition_kills_in_the_then_branch_R18",
                "w02_5534_imported_getter_in_a_condition_kills_in_the_then_branch_R18",
                "w03_5534_source_getter_in_a_condition_kills_in_the_then_branch_R18",
                "w04_5534_getter_in_a_condition_kills_in_the_else_branch_R18",
                "w05_5534_plain_condition_keeps_the_fact_R18",
                "w06_5534_call_in_a_condition_with_an_initializer_R18",
                "w07_5534_stable_getter_in_a_condition_keeps_the_fact_R18",
                "w08_5534_member_path_stays_rejected_R18",
                "w09_5534_test_after_the_call_still_narrows_the_branch_R18",
                "w10_5534_assignment_in_a_condition_kills_in_the_branch_R18",
                "w11_5534_type_test_after_the_call_narrows_the_branch_R18",
                "w12_5534_type_test_after_the_call_with_an_initializer_R18",
                "w13_5534_callable_alias_assigned_after_its_call_R18",
                "w14_5534_callable_alias_assigned_after_its_call_with_an_initializer_R18",
                "w15_5534_closure_created_in_a_condition_keeps_a_member_path_R18",
                "w16_5534_closure_created_in_a_statement_keeps_a_member_path_R18",
                "w17_5534_type_test_after_the_call_narrows_a_member_path_R18",
                "w18_5534_subtype_fact_is_not_restored_by_a_stale_type_test_R18",
                "w19_5534_nullable_value_is_not_restored_by_a_stale_type_test_R18",
                "w20_5534_condition_in_the_then_branch_does_not_reach_the_else_branch_R18",
                "w21_5534_condition_in_the_then_branch_with_an_initializer_R18",
                "w22_5534_condition_in_a_braced_then_branch_does_not_reach_the_else_branch_R18",
                "w23_5534_property_pattern_after_the_call_narrows_the_branch_R18",
                "w24_5534_property_pattern_after_the_call_with_an_initializer_R18",
                "w25_5534_type_test_whose_getter_removes_the_fact_is_not_restored_R18",
                "w26_5534_property_pattern_whose_getter_removes_the_fact_is_not_restored_R18",
                "w27_5534_type_test_whose_getter_removes_a_guarded_fact_narrows_nothing_R18",
                "w28_5534_type_test_whose_getter_removes_the_value_narrows_nothing_R18",
                "w29_5534_getter_in_a_pattern_keeps_a_local_it_cannot_assign_R18",
                "w30_5534_constant_pattern_whose_call_removes_the_value_narrows_nothing_R18",
                "w31_5534_condition_in_the_then_branch_of_if_let_does_not_reach_the_else_branch_R18",
                "w32_5534_condition_in_a_braced_then_branch_of_if_let_does_not_reach_the_else_branch_R18",
                "w33_5534_alias_assigned_after_a_test_keeps_the_test_R18",
                "w34_5534_if_let_guard_fact_does_not_hide_the_outer_fact_for_the_else_branch_R18",
                "w35_5534_alias_assigned_before_a_test_reaches_the_test_R18",
                "w36_5534_static_read_of_a_type_with_a_call_initializer_in_a_condition_kills_R18",
                "w37_5534_static_read_of_a_literal_only_type_in_a_condition_keeps_the_fact_R18",
                "w38_5534_imported_indexer_in_a_condition_follows_the_stable_list_R18",
                "w39_5534_initializer_effect_is_not_restored_for_the_else_branch_R18",
                "w40_5534_initializer_effect_applies_before_the_branches_R18",
                "w41_5534_if_let_header_effect_is_not_restored_for_the_else_branch_R18",
                "w42_5534_if_let_guard_reads_aliases_at_each_test_R18",
                "w43_5534_pattern_check_in_the_first_statement_knows_the_closures_R18",
                "w44_5534_alias_gained_earlier_in_an_and_chain_reaches_the_test_R18",
                "w45_5534_if_let_header_is_read_from_its_entry_aliases_R18",
                "w46_5534_alias_gained_under_an_or_does_not_reach_the_test_R18",
                "x01_5215_getter_in_condition_kills_the_member_path_R14",
                "x02_5215_stable_read_in_condition_keeps_the_member_path_R14",
                "y01_5593_constant_pattern_on_object_calls_a_user_equals_in_a_condition_R19",
                "y02_5593_list_pattern_calls_an_imported_count_that_runs_user_code_R19",
                "y03_5593_constant_pattern_on_object_in_a_statement_kills_R19",
                "y04_5593_constant_pattern_whose_equals_removes_the_value_narrows_nothing_R19",
                "y05_5593_list_pattern_in_a_statement_kills_R19",
                "y06_5593_list_pattern_getter_kills_the_member_path_R19",
                "y07_5593_constant_pattern_on_a_primitive_keeps_the_fact_R19",
                "y08_5593_constant_pattern_on_a_string_keeps_the_fact_R19",
                "y09_5593_constant_pattern_on_a_nullable_primitive_keeps_the_fact_R19",
                "y10_5593_nil_pattern_on_object_keeps_the_fact_R19",
                "y11_5593_list_pattern_on_a_list_keeps_the_fact_R19",
                "y12_5593_list_pattern_on_an_array_keeps_the_fact_R19",
                "y13_5593_float_constant_on_object_keeps_the_fact_R19",
                "y14_5593_switch_constant_arm_on_object_kills_R19",
                "y15_5593_constant_pattern_keeps_a_by_reference_fact_like_a_plain_call_R19",
                "y16_5593_nil_pattern_on_a_nullable_object_keeps_the_fact_R19",
                "y17_5593_nil_pattern_on_a_nullable_value_keeps_the_fact_R19",
                "y18_5593_empty_list_pattern_reads_no_element_R19",
                "y19_5593_slice_only_list_pattern_reads_no_element_R19",
                "y20_5593_discard_element_reads_no_element_R19",
                "y21_5593_list_pattern_element_reads_an_unlisted_indexer_R19",
                "y22_5593_composite_discard_element_reads_no_element_R19",
                "y23_5593_reference_default_pattern_on_a_nullable_object_keeps_the_fact_R19",
                "y24_5593_default_of_a_type_parameter_is_not_null_R19",
                "y25_5593_empty_property_pattern_on_a_value_element_reads_no_element_R19",
                "y26_5593_default_of_a_source_class_is_null_R19",
                "y27_5593_default_of_an_enum_constrained_type_parameter_is_not_null_R19",
                "y28_5593_default_of_a_class_constrained_type_parameter_is_null_R19",
                "z01_5599_open_auto_property_in_a_loop_can_run_an_override_R14",
                "z02_5599_open_auto_property_read_removes_a_by_reference_fact_R14",
                "z03_5599_interface_property_read_removes_a_by_reference_fact_R14",
                "z04_5599_auto_property_that_is_not_open_keeps_the_fact_R14",
                "z05_5599_auto_override_on_a_receiver_that_is_not_open_keeps_the_fact_R14",
                "z06_5599_inherited_open_auto_property_on_a_sealed_receiver_keeps_the_fact_R14",
                "z07_5599_sealed_receiver_still_runs_an_inherited_computed_override_R14",
                "z08_5599_auto_override_in_an_open_class_can_be_overridden_again_R14",
                "z09_5599_open_auto_property_write_removes_a_global_fact_R14",
                "z10_5599_open_auto_property_in_a_condition_removes_a_global_fact_R14",
                "z11_5599_open_auto_property_on_a_type_parameter_receiver_R14",
                "z12_5599_open_auto_property_in_a_property_pattern_R14",
                "z13_5599_open_auto_property_read_kills_the_member_path_R14",
                "z14_5599_open_auto_property_read_removes_a_closure_assigned_fact_R14",
                "z15_5599_initializer_of_a_construction_keeps_the_fact_R14",
                "z16_5599_property_pattern_on_a_sealed_receiver_keeps_the_fact_R14",
                "z17_5599_constructor_store_of_a_get_only_auto_override_keeps_the_fact_R14",
                "z18_5599_sealed_hierarchy_receiver_can_have_an_overriding_subclass_R14",
                "z19_5663_function_literal_converted_by_a_user_operator_removes_a_by_reference_fact_R12",
                "z20_5663_arrow_lambda_converted_by_a_user_operator_removes_a_by_reference_fact_R12",
                "z21_5663_function_literal_converted_by_a_user_operator_in_a_loop_removes_a_by_reference_fact_R12",
                "z22_5663_function_literal_converted_by_a_user_operator_in_a_condition_removes_a_by_reference_fact_R18",
                "z23_5663_function_literal_passed_to_a_delegate_parameter_keeps_a_by_reference_fact_R12",
                "z24_5665_relational_pattern_operand_converted_by_a_user_operator_in_a_loop_removes_a_by_reference_fact_R12",
                "z25_5665_relational_pattern_operand_converted_by_a_user_operator_in_a_condition_removes_a_by_reference_fact_R18",
                "z26_5665_relational_pattern_operand_converted_by_a_user_operator_in_a_switch_case_removes_a_by_reference_fact_R19",
                "z27_5665_relational_pattern_operand_converted_by_a_user_operator_in_a_switch_expression_removes_a_by_reference_fact_R19",
                "z28_5665_relational_pattern_without_a_conversion_operator_keeps_a_by_reference_fact_R12",
                "z29_5663_lifted_user_conversion_in_an_initializer_removes_a_global_fact_R11"
            },
            names
        )
    }

    shared {
        private const RunTimeout int32 = 60_000

        /// The probe rows.
        /// @returns Name, source, diagnostics, kind, output, ADR row that flips it.
        func Rows() sequence[[]object] {
            yield []object{"c1_catch_return_finally", `func Get() string? { return "a" }
func Consume(n int32) { Console.WriteLine(n) }
func Run() int32 {
    var s string? = Get()
    if s == nil { return 0 }
    try {
        throw Exception("x")
    } catch {
        s = nil
        return 0
    } finally {
        Consume(s.Length)
    }
}
func Main() { Console.WriteLine(Run()) }`, "GS0158@12:19", "reject", "", ""}
            yield []object{"c3a_goto_inside", `func Get() string? { return nil }
func Consume(n int32) { Console.WriteLine(n) }
func Run(skip bool) int32 {
    var s string? = Get()
    if skip { goto Inside }
    if s == nil { return 0 }
    Again:
    Consume(s.Length)
    Inside:
    goto Again
}
func Main() { Console.WriteLine(Run(true)) }`, "GS0158@8:15", "reject", "", ""}
            yield []object{"c3b_goto_cycle", `func Get() string? { return nil }
func Consume(n int32) { Console.WriteLine(n) }
func Run(flag bool) int32 {
    var s string? = Get()
    if s == nil { return 0 }
    A:
    Consume(s.Length)
    if flag { goto C }
    B:
    goto A
    C:
    s = nil
    goto B
}
func Main() { Console.WriteLine(Run(true)) }`, "GS0158@7:15", "reject", "", ""}
            yield []object{"c5_alias_reassigned_in_loop", `func Get() string? { return "a" }
func External() { }
func Run(n int32) int32 {
    var s string? = Get()
    if s == nil { return 0 }
    var action (() -> void) = External
    let clear = func() { s = nil }
    var total = 0
    for var i = 0; i < n; i++ {
        total = total + s.Length
        action()
        action = clear
    }
    return total
}
func Main() { Console.WriteLine(Run(3)) }`, "GS0158@10:27", "reject", "", ""}
            yield []object{"c6_callable_argument", `func Get() string? { return "a" }
func Invoke(f () -> void) { f() }
func Run(n int32) int32 {
    var s string? = Get()
    if s == nil { return 0 }
    let clear = func() { s = nil }
    var total = 0
    for var i = 0; i < n; i++ {
        total = total + s.Length
        Invoke(clear)
    }
    return total
}
func Main() { Console.WriteLine(Run(3)) }`, "GS0158@9:27", "reject", "", ""}
            yield []object{"c7_ref_param_callback", `func Run(ref text string?, callback () -> void, n int32) int32 {
    if text == nil { return 0 }
    var total = 0
    for var i = 0; i < n; i++ {
        total = total + text.Length
        callback()
    }
    return total
}
func Main() {
    var t string? = "ab"
    Console.WriteLine(Run(ref t, () -> { t = nil }, 2))
}`, "GS0158@5:30", "reject", "", ""}
            yield []object{"c8b_member_hiding_loop_ctor", `open class Animal {
    prop Name string -> "animal"
}
class Dog : Animal {
    prop Name string -> "dog"
}
func Run(n int32) string {
    var x Animal = Dog()
    var last = ""
    if x is Dog {
        for var i = 0; i < n; i++ {
            last = x.Name
            x = Dog()
        }
    }
    return last
}
func Main() { Console.WriteLine(Run(2)) }`, "", "run", "dog", ""}
            yield []object{"c8_member_hiding_loop", `open class Animal {
    prop Name string -> "animal"
}
class Dog : Animal {
    prop Name string -> "dog"
}
func Run(n int32) string {
    var x Animal = Dog{}
    var last = ""
    if x is Dog {
        for var i = 0; i < n; i++ {
            last = x.Name
            x = Dog{}
        }
    }
    return last
}
func Main() { Console.WriteLine(Run(2)) }`, "", "run", "dog", "ADR-0213 R7 (d) (L1)"}
            yield []object{"cA_filter_write", `func Get() string? { return "a" }
func Clear(ref s string?) bool {
    s = nil
    return false
}
func Run() int32 {
    var s string? = Get()
    if s == nil { return 0 }
    try {
        throw Exception("x")
    } catch when Clear(ref s) {
        return 1
    } catch {
        return s.Length
    }
}
func Main() { Console.WriteLine(Run()) }`, "GS0158@14:18", "reject", "", ""}
            yield []object{"cB_local_function_captures", `func Get() string? { return "a" }
func Run(n int32) int32 {
    var s string? = Get()
    if s == nil { return 0 }
    let clear = func() { s = nil }
    let twice = func() {
        clear()
        clear()
    }
    var total = 0
    for var i = 0; i < n; i++ {
        total = total + s.Length
        twice()
    }
    return total
}
func Main() { Console.WriteLine(Run(2)) }`, "GS0158@12:27", "reject", "", ""}
            yield []object{"cC_finally_restores_on_jump", `func Run() int32 {
    var x string? = nil
    x = "safe"
    var count = 0
    Again:
    let length = x.Length
    if count == 0 {
        count++
        try {
            x = nil
            goto Again
        } finally {
            x = "safe"
        }
    }
    return length
}
func Main() { Console.WriteLine(Run()) }`, "GS0158@6:20", "reject", "", "ADR-0213 R8 (a') (L2)"}
            yield []object{
                "d01_5461_closure_stored_in_an_external_function_value_in_a_for_loop_kills_its_alias",
                `import System
class C {
    var Value int32 = 1
}
func Run(cb () -> void) int32 {
    var x C? = C{}
    let h = func() { x = nil }
    var g () -> void = cb
    var total = 0
    for var i = 0; i < 2; i++ {
        if x != nil {
            g()
            total += x.Value
        }
        g = h
    }
    return total
}
func Main() { Console.WriteLine(Run(func() { })) }`,
                "GS0129@13:19 GS0158@13:24",
                "reject",
                "",
                "ADR-0213 section 13 (#5461)"
            }
            yield []object{
                "d02_5461_closure_stored_in_an_external_function_value_in_a_while_loop_kills_its_alias",
                `import System
class C {
    var Value int32 = 1
}
func Run(cb () -> void) int32 {
    var x C? = C{}
    let h = func() { x = nil }
    var g () -> void = cb
    var total = 0
    var i = 0
    while i < 2 {
        if x != nil {
            g()
            total += x.Value
        }
        g = h
        i++
    }
    return total
}
func Main() { Console.WriteLine(Run(func() { })) }`,
                "GS0129@14:19 GS0158@14:24",
                "reject",
                "",
                "ADR-0213 section 13 (#5461)"
            }
            yield []object{
                "d03_5461_closure_stored_in_an_external_function_value_in_a_bare_for_kills_its_alias",
                `import System
class C {
    var Value int32 = 1
}
func Run(cb () -> void) int32 {
    var x C? = C{}
    let h = func() { x = nil }
    var g () -> void = cb
    var total = 0
    var i = 0
    for {
        if i == 2 { break }
        if x != nil {
            g()
            total += x.Value
        }
        g = h
        i++
    }
    return total
}
func Main() { Console.WriteLine(Run(func() { })) }`,
                "GS0129@15:19 GS0158@15:24",
                "reject",
                "",
                "ADR-0213 section 13 (#5461)"
            }
            yield []object{
                "d04_5461_closure_stored_in_an_external_function_value_in_a_do_while_loop_kills_its_alias",
                `import System
class C {
    var Value int32 = 1
}
func Run(cb () -> void) int32 {
    var x C? = C{}
    let h = func() { x = nil }
    var g () -> void = cb
    var total = 0
    var i = 0
    do {
        if x != nil {
            g()
            total += x.Value
        }
        g = h
        i++
    } while i < 2
    return total
}
func Main() { Console.WriteLine(Run(func() { })) }`,
                "GS0129@14:19 GS0158@14:24",
                "reject",
                "",
                "ADR-0213 section 13 (#5461)"
            }
            yield []object{"d05_5461_function_value_that_the_loop_does_not_assign_stays_external", `import System
class C {
    var Value int32 = 1
}
func Run(cb () -> void) int32 {
    var x C? = C{}
    let h = func() { x = nil }
    var g () -> void = cb
    var total = 0
    for var i = 0; i < 2; i++ {
        if x != nil {
            g()
            total += x.Value
        }
    }
    h()
    return total
}
func Main() { Console.WriteLine(Run(func() { })) }`, "", "run", "2", "ADR-0213 section 13 (#5461)"}
            yield []object{
                "d06_5461_named_function_stored_in_a_function_value_in_a_loop_kills_its_alias",
                `import System
class C {
    var Value int32 = 1
}
func Other() { }
func Run(cb () -> void) int32 {
    var x C? = C{}
    let h = func() { x = nil }
    var g () -> void = cb
    var total = 0
    for var i = 0; i < 2; i++ {
        if x != nil {
            g()
            total += x.Value
        }
        g = Other
    }
    h()
    return total
}
func Main() { Console.WriteLine(Run(func() { })) }`,
                "GS0129@14:19 GS0158@14:24",
                "reject",
                "",
                "ADR-0213 section 13 (#5461)"
            }
            yield []object{"d1b_enclosing_filter_order", `func Get() string? { return "a" }
func Clear(ref s string?) bool {
    Console.WriteLine("filter")
    s = nil
    return true
}
func Run() int32 {
    var s string? = Get()
    if s == nil { return 0 }
    try {
        try {
            throw Exception("x")
        } finally {
            Console.WriteLine("finally: " + (s ?? "nil"))
            Console.WriteLine(s.Length)
        }
    } catch when Clear(ref s) {
        return 1
    }
    return 2
}
func Main() { Console.WriteLine(Run()) }`, "GS0158@15:33", "reject", "", ""}
            yield []object{"d1_enclosing_filter_before_finally", `func Get() string? { return "a" }
func Consume(n int32) { Console.WriteLine(n) }
func Clear(ref s string?) bool {
    s = nil
    return true
}
func Run() int32 {
    var s string? = Get()
    if s == nil { return 0 }
    try {
        try {
            throw Exception("x")
        } finally {
            Consume(s.Length)
        }
    } catch when Clear(ref s) {
        return 1
    }
    return 2
}
func Main() { Console.WriteLine(Run()) }`, "GS0158@14:23", "reject", "", ""}
            yield []object{"d2_shadowed_type_name", `import System.Text
func Get() StringBuilder? { return StringBuilder() }
func Run(n int32) int32 {
    var s StringBuilder? = Get()
    if s == nil { return 0 }
    let StringBuilder = func() StringBuilder? { return nil }
    var total = 0
    for var i = 0; i < n; i++ {
        total = total + s.Length
        s = StringBuilder()
    }
    return total
}
func Main() { Console.WriteLine(Run(2)) }`, "GS0158@9:27", "reject", "", ""}
            yield []object{"d3b_global_straight_line", `var text string? = nil
func Clear() { text = nil }
func Run() int32 {
    text = "safe"
    Clear()
    return text.Length
}
Console.WriteLine(Run())`, "GS0158@6:17 GS0286@8:1", "reject", "", ""}
            yield []object{"d3_global_written_by_callee", `var text string? = nil
func Clear() { text = nil }
func Run(n int32) int32 {
    text = "safe"
    var total = 0
    for var i = 0; i < n; i++ {
        total = total + text.Length
        Clear()
    }
    return total
}
Console.WriteLine(Run(2))`, "GS0158@7:30 GS0286@12:1", "reject", "", ""}
            yield []object{"d4b_ref_local_straight_line", `class C {
    var Value int32 = 1
}
func Run() int32 {
    var x C? = C{}
    let ref a C? = x
    if a == nil { return 0 }
    x = nil
    return a.Value
}
func Main() { Console.WriteLine(Run()) }`, "GS0158@9:14", "reject", "", ""}
            yield []object{"d4_ref_local_alias", `class C {
    var Value int32 = 1
}
func Run(n int32) int32 {
    var x C? = C{}
    let ref a C? = x
    if a == nil { return 0 }
    var total = 0
    for var i = 0; i < n; i++ {
        total = total + a.Value
        x = nil
    }
    return total
}
func Main() { Console.WriteLine(Run(2)) }`, "GS0158@10:27", "reject", "", ""}
            yield []object{"d5_strengthened_fact_join", `open class Animal {
    var Name string = "a"
}
class Dog : Animal { }
func Run(x Animal?) string {
    if x != nil {
        if x is Dog { /* Only the condition affects the tested path. */ }
        return x.Name
    }
    return ""
}
func Main() { Console.WriteLine(Run(Dog())) }`, "", "run", "a", ""}
            yield []object{"d6_nonCompleting_finally", `func Run() int32 {
    var x string? = nil
    x = "safe"
    goto After
Enter:
    x = nil
    goto Use
After:
    try {
        goto Enter
    }
    finally {
        return 4
    }
Use:
    return x.Length
}
func Main() { Console.WriteLine(Run()) }`, "", "run", "4", ""}
            yield []object{"e10_nested_block_lift", `func Get() string? { return nil }
func Run() int32 {
    var s string? = Get()
    {
        if s == nil { return 0 }
    }
    return s.Length
}
func Main() { Console.WriteLine(Run()) }`, "", "run", "0", ""}
            yield []object{"e11_bang_narrows", `func Get() string? { return nil }
func Run() int32 {
    var s string? = Get()
    let n = s!!.Length
    return n + s.Length
}
func Main() { Console.WriteLine(Run()) }`, "GS0158@5:18", "reject", "", ""}
            yield []object{"e12_loop_in_if_branch", `func Get() string? { return nil }
func Run(c bool, n int32) int32 {
    var s string? = Get()
    if c {
        s = "a"
        var i = 0
        while i < n { i = i + 1 }
    } else {
        s = "b"
    }
    return s.Length
}
func Main() { Console.WriteLine(Run(true, 2)) }`, "", "run", "1", ""}
            yield []object{"e13_loop_while_cond", `class Node {
    var Value int32
    var Next Node?
}
func Run(start Node?) int32 {
    var node = start
    var total = 0
    while node != nil {
        total = total + node.Value
        node = node.Next
    }
    return total
}
func Main() { Console.WriteLine(Run(nil)) }`, "", "run", "0", ""}
            yield []object{"e14_closure_var", `func Get() string? { return nil }
func Run() int32 {
    var s string? = Get()
    if s == nil { return 0 }
    let f = () -> s.Length
    return f()
}
func Main() { Console.WriteLine(Run()) }`, "GS0158@5:21", "reject", "", ""}
            yield []object{"e15_backward_goto", `func Get() string? { return nil }
func Run(n int32) int32 {
    var s string? = Get()
    if s == nil { return 0 }
    var i = 0
    again:
    i = i + s.Length
    s = "ab"
    if i < n { goto again }
    return i
}
func Main() { Console.WriteLine(Run(5)) }`, "", "run", "0", "ADR-0213 R8 (L2)"}
            yield []object{"e16_shadow_in_loop", `func Get() string? { return nil }
func Run(n int32) int32 {
    var s string? = Get()
    if s == nil { return 0 }
    var total = 0
    for var i = 0; i < n; i++ {
        var s string? = nil
        s = "zz"
        total = total + 1
    }
    return total + s.Length
}
func Main() { Console.WriteLine(Run(2)) }`, "", "run", "0", ""}
            yield []object{"e17_assign_in_exiting_branch", `func Get() string? { return nil }
func Run(c bool) int32 {
    var s string? = Get()
    if s == nil { return 0 }
    if c {
        s = nil
        return -1
    }
    return s.Length
}
func Main() { Console.WriteLine(Run(false)) }`, "", "run", "0", ""}
            yield []object{"e18_backward_goto_nowrite", `func Get() string? { return nil }
func Run(n int32) int32 {
    var s string? = Get()
    if s == nil { return 0 }
    var i = 0
    again:
    i = i + s.Length
    if i < n { goto again }
    return i
}
func Run2(n int32) int32 {
    var s string? = Get()
    if s == nil { return 0 }
    var i = 0
    again:
    i = i + s.Length
    s = Get()
    if s == nil { return 0 }
    if i < n { goto again }
    return i
}
func Main() { Console.WriteLine(Run(5)) }`, "GS0158@16:15", "reject", "", "ADR-0213 R8 (L2)"}
            yield []object{"e19_try_in_branch_and_finally", `func Get() string? { return nil }
func Work() { }
func Run(c bool) int32 {
    var s string? = Get()
    if c {
        s = "a"
        try { Work() } finally { Work() }
    } else {
        s = "b"
    }
    return s.Length
}
func Run2() int32 {
    var s string? = Get()
    try {
        Work()
    } finally {
        s = "f"
    }
    return s.Length
}
func Main() { Console.WriteLine(Run(true)) }`, "", "run", "1", ""}
            yield []object{"e1_ifjoin", `func Get() string? { return nil }
func Run(c bool) int32 {
    var s string? = Get()
    if s == nil { s = "a" }
    return s.Length
}
func Main() { Console.WriteLine(Run(true)) }`, "", "run", "1", ""}
            yield []object{"e20_global_let_narrows", `open class Animal { var Name string = "" }
class Dog : Animal { func Bark() string { return "woof" } }
let a Animal = Dog()
if a is Dog {
    Console.WriteLine(a.Bark())
}`, "GS0159@5:25", "reject", "", ""}
            yield []object{"e21_predicate_memberpath_lift", `class Box {
    let Name string?
    init(n string?) { Name = n }
}
func Run(b Box) int32 {
    if string.IsNullOrEmpty(b.Name) { return 0 }
    return b.Name.Length
}
func Run2(b Box) int32 {
    if b.Name == nil { return 0 }
    return b.Name.Length
}
func Main() { Console.WriteLine(Run(Box("ab"))) }`, "", "run", "2", ""}
            yield []object{"e2b_loop_read_before_exitwrite", `func Get() string? { return nil }
func Run(c bool, n int32) int32 {
    var s string? = Get()
    if s == nil { return 0 }
    var i = 0
    var total = 0
    while i < n {
        total = total + s.Length
        if c {
            s = nil
            break
        }
        i = i + 1
    }
    return total
}
func Main() { Console.WriteLine(Run(true, 3)) }`, "GS0158@8:27", "reject", "", "ADR-0213 R7 (a) (L1)"}
            yield []object{"e2_loop_exitwrite", `func Get() string? { return nil }
func Run(c bool, n int32) int32 {
    var s string? = Get()
    if s == nil { return 0 }
    var i = 0
    var total = 0
    while i < n {
        if c {
            s = nil
            break
        }
        total = total + s.Length
        i = i + 1
    }
    return total
}
func Main() { Console.WriteLine(Run(true, 3)) }`, "GS0158@12:27", "reject", "", ""}
            yield []object{"e3_loop_nonnull_reassign", `class Node { var Value int32 }
func Make() Node { return Node() }
func Get() Node? { return nil }
func Run(n int32) int32 {
    var node Node? = Get()
    if node == nil { return 0 }
    var i = 0
    var total = 0
    while i < n {
        total = total + node.Value
        node = Make()
        i = i + 1
    }
    return total
}
func Main() { Console.WriteLine(Run(3)) }`, "GS0158@10:30", "reject", "", "ADR-0213 R7 (b) (L1)"}
            yield []object{"e4_loop_nullable_reassign", `class Node {
    var Value int32
    var Next Node?
}
func Get() Node? { return nil }
func Run(n int32) int32 {
    var node Node? = Get()
    if node == nil { return 0 }
    var i = 0
    var total = 0
    while i < n {
        total = total + node.Value
        node = node.Next
        i = i + 1
    }
    return total
}
func Main() { Console.WriteLine(Run(3)) }`, "GS0158@12:30 GS0158@13:21", "reject", "", ""}
            yield []object{"e5_goto_disables_join", `func Get() string? { return nil }
func Run(c bool) int32 {
    var s string? = Get()
    if s == nil { s = "a" }
    if c { goto done }
    Console.WriteLine("x")
    done:
    return s.Length
}
func Main() { Console.WriteLine(Run(true)) }`, "", "run", "1", "R6"}
            yield []object{"e6_catch_sees_pretry", `func Get() string? { return "a" }
func Boom() { throw Exception("x") }
func Run() int32 {
    var s string? = Get()
    if s == nil { return 0 }
    try {
        s = nil
        Boom()
    } catch {
        return s.Length
    }
    return 1
}
func Main() { Console.WriteLine(Run()) }`, "GS0158@10:18", "reject", "", ""}
            yield []object{"e7_memberpath_earlyexit", `open class Animal { var Name string = "" }
class Dog : Animal { func Bark() string { return "woof" } }
class Box {
    let Pet Animal?
    init(p Animal?) { Pet = p }
}
func Run(b Box) string {
    if b.Pet == nil { return "" }
    return b.Pet.Name
}
func Run2(b Box) string {
    if b.Pet is Dog { /* Only the condition affects the tested path. */ } else { return "" }
    return b.Pet.Bark()
}
func Run3(b Box) string {
    if b.Pet !is Dog { return "" }
    return b.Pet.Bark()
}
func Main() { Console.WriteLine(Run2(Box(Dog()))) }`, "", "run", "woof", ""}
            yield []object{"e8_else_exit", `func Get() string? { return nil }
func Run() int32 {
    let s string? = Get()
    if s != nil { Console.WriteLine("y") } else { return 0 }
    return s.Length
}
func Main() { Console.WriteLine(Run()) }`, "", "run", "0", ""}
            yield []object{"e9_switch_assign_join", `func Run(k int32) int32 {
    var s string? = nil
    switch k {
        case 1 { s = "a" }
        case 2 { s = "bb" }
        default { return 0 }
    }
    return s.Length
}
func Main() { Console.WriteLine(Run(1)) }`, "", "run", "1", ""}
            yield []object{"f1_dog_cat_join", `open class Animal {
    var Name string = "a"
}
class Dog : Animal { }
class Cat : Animal { }
func Run(x Animal?, c bool) string {
    if c {
        if x !is Dog { return "" }
    } else {
        if x !is Cat { return "" }
    }
    return x.Name
}
func Main() { Console.WriteLine(Run(Dog(), true)) }`, "", "run", "a", ""}
            yield []object{"f2_ref_element_alias", `class C {
    var Value int32 = 1
}
func Run() int32 {
    var xs = []C?{C{}}
    let ref a C? = xs[0]
    if a == nil { return 0 }
    xs[0] = nil
    return a.Value
}
func Main() { Console.WriteLine(Run()) }`, "GS0158@9:14", "reject", "", ""}
            yield []object{"f3_replacement_exception_filter", `func Get() string? { return "a" }
func Clear(ref s string?) bool {
    s = nil
    return true
}
func Run() int32 {
    var s string? = Get()
    if s == nil { return 0 }
    try {
        try {
            try {
                throw FormatException("f")
            } finally {
                throw InvalidOperationException("g")
            }
        } catch (InvalidOperationException) {
            return s.Length
        }
    } catch (FormatException) when Clear(ref s) {
        return 0
    }
    return 2
}
func Main() { Console.WriteLine(Run()) }`, "GS0158@17:22", "reject", "", ""}
            yield []object{"f4_nullable_construction_boxes_nil", `func Get() object? { return "a" }
func Run(n int32) int32 {
    var x object? = Get()
    if x == nil { return 0 }
    var total = 0
    for var i = 0; i < n; i++ {
        total = total + x.ToString().Length
        x = System.Nullable[int32]()
    }
    return total
}
func Main() { Console.WriteLine(Run(2)) }`, "GS0159@7:27", "reject", "", ""}
            yield []object{"f5_iterator_assigns_global", `var text string? = nil
func Items() sequence[int32] {
    text = nil
    yield 1
}
func Run() int32 {
    let items = Items()
    text = "safe"
    for item in items { /* The loop header is under test. */
    }
    return text.Length
}
Console.WriteLine(Run())`, "GS0158@11:17 GS0286@13:1", "reject", "", ""}
            yield []object{"f6_else_exit_hidden_member", `open class Animal {
    prop Name string -> "animal"
}
class Dog : Animal {
    prop Name string -> "dog"
}
func Run(x Animal) string {
    if x is Dog { /* Only the condition affects the tested path. */ } else { return "" }
    return x.Name
}
func Main() { Console.WriteLine(Run(Dog())) }`, "", "run", "dog", ""}
            yield []object{"g1_three_predecessor_goto", `open class Animal {
    var Name string = "a"
}
class Dog : Animal { }
class Cat : Animal { }
func Run(x object?, k int32) string {
    if k == 0 {
        if x !is Dog { return "" }
        goto Done
    }
    if k == 1 {
        if x !is Cat { return "" }
        goto Done
    }
    if x !is Animal { return "" }
    Done:
    return x.Name
}
func Main() { Console.WriteLine(Run(Dog(), 0)) }`, "", "run", "a", "R6"}
            yield []object{"g1_with_break", `import System
open class Animal {
    var Name string = "a"
}
class Dog : Animal { }
class Cat : Animal { }
func Run(x object?, k int32) string {
    while true {
        if k == 0 {
            if x !is Dog { return "" }
            break
        }
        if k == 1 {
            if x !is Cat { return "" }
            break
        }
        if x !is Animal { return "" }
        break
    }
    return x.Name
}
func Main() { Console.WriteLine(Run(Dog(), 0)) }`, "", "run", "a", "ADR-0213 section 13, table 9 (#5460)"}
            yield []object{"g2_ref_param_aliases_element", `class C {
    var Value int32 = 1
}
func Run(ref a C?, xs []C?) int32 {
    if a == nil { return 0 }
    xs[0] = nil
    return a.Value
}
func Main() {
    var xs = []C?{C{}}
    Console.WriteLine(Run(ref xs[0], xs))
}`, "GS0158@7:14", "reject", "", ""}
            yield []object{"g3_switch_failed_guard", `func Get() string? { return "a" }
func Clear(ref s string?) bool {
    s = nil
    return false
}
func Run() int32 {
    var s string? = Get()
    if s == nil { return 0 }
    switch 1 {
        case 1 when Clear(ref s) { return 0 }
    }
    return s.Length
}
func Main() { Console.WriteLine(Run()) }`, "GS0158@12:14", "reject", "", "stays rejected (dispatch state threading)"}
            yield []object{"g4_overload_ambiguity_after_join", `interface IA { }
interface IB { }
class Both : IA, IB { }
class Factory {
    shared {
        func Take(a IA) string { return "IA" }
        func Take(b IB) string { return "IB" }
    }
}
func Run(x IA) string {
    if x is Both { /* Only the condition affects the tested path. */ } else { return "" }
    return Factory.Take(x)
}
func Main() { Console.WriteLine(Run(Both())) }`, "GS0160@12:20", "reject", "", ""}
            yield []object{"g5_yield_after_guard", `func Get() string? { return "a" }
func Items() sequence[int32] {
    var s string? = Get()
    let clear = func() { s = nil }
    if s != nil {
        yield 0
        yield s.Length
    }
}
func Main() {
    for item in Items() {
        Console.WriteLine(item)
    }
}`, "", "run", "0|1", "R13 (GS0158 after)"}
            yield []object{"h1_by_ref_param_survives_calls", `import System.Collections.Generic
class P { var Value int32 = 1 }
func Touch(p P) int32 { return p.Value }
func Find(frames List[Dictionary[P, string]], c P?, out path P?, out found string?) bool {
    path = c
    if path == nil {
        found = nil
        return false
    }
    for var i = 0; i < frames.Count; i++ {
        if frames[i].TryGetValue(path, out found) {
            return Touch(path) + path.Value == 2
        }
    }
    found = nil
    return false
}
func Main() {
    let c = P{}
    let frames = List[Dictionary[P, string]]()
    frames.Add(Dictionary[P, string]{[c] = "x"})
    var p P? = nil
    var t string? = nil
    Console.WriteLine(Find(frames, c, out p, out t))
}`, "GS0155@11:34 GS0154@12:26 GS0158@12:39", "reject", "", "R12 amendment A3; unknown externally supplied comparer (#5326)"}
            yield []object{"h2_limitation_call_with_container_operand", `class C {
    var Value int32 = 1
}
func Clear(xs []C?) { xs[0] = nil }
func Run(ref a C?, xs []C?) int32 {
    if a == nil { return 0 }
    Clear(xs)
    return a.Value
}
func Main() {
    var xs = []C?{C{}}
    Console.WriteLine(Run(ref xs[0], xs))
}`, "GS0158@8:14", "reject", "", "R12 (#5326)"}
            yield []object{"h3_limitation_call_writes_global", `class C {
    var Value int32 = 1
}
var g C? = C{}
func Clear() { g = nil }
func Run(ref a C?) int32 {
    if a == nil { return 0 }
    Clear()
    return a.Value
}
Console.WriteLine(Run(ref g))`, "GS0158@9:14 GS0286@11:1", "reject", "", "R12 (#5326)"}
            yield []object{"h4_same_variable_two_ref_arguments", `class C {
    var Value int32 = 1
}
func Clear2(ref x C?, ref y C?) { x = nil }
func Run(ref a C?, ref b C?) int32 {
    if a == nil { return 0 }
    Clear2(ref b, ref b)
    return a.Value
}
func Main() {
    var v C? = C{}
    Console.WriteLine(Run(ref v, ref v))
}`, "GS0158@8:14", "reject", "", ""}
            yield []object{"h5_generic_by_ref_parameters_may_overlap", `class C {
}
class Box[T] {
    var Item int32 = 1
}
func Run[T](ref a Box[T]?, ref b Box[C]?) int32 {
    if a == nil { return 0 }
    b = nil
    return a.Item
}
func Main() {
    var x Box[C]? = Box[C]()
    Console.WriteLine(Run[C](ref x, ref x))
}`, "GS0158@9:14", "reject", "", ""}
            yield []object{"h6_null_assertion_repeats_ref_argument", `class C {
    var Value int32 = 1
}
func Clear(ref x C?, y C) { x = nil }
func Run(ref a C?, ref b C?) int32 {
    if a == nil { return 0 }
    Clear(ref b, b!!)
    return a.Value
}
func Main() {
    var v C? = C{}
    Console.WriteLine(Run(ref v, ref v))
}`, "GS0158@8:14", "reject", "", ""}
            yield []object{"h7_conditional_address_repeats_ref_argument", `class C {
    var Value int32 = 1
}
func Clear2(ref x C?, ref y C?) { x = nil }
func Run(ref a C?, ref b C?, flag bool) int32 {
    if a == nil { return 0 }
    Clear2(ref flag ? b : b, ref b)
    return a.Value
}
func Main() {
    var v C? = C{}
    Console.WriteLine(Run(ref v, ref v, true))
}`, "GS0158@8:14", "reject", "", ""}
            yield []object{"h8_nested_annotation_by_ref_parameters_overlap", `class C {
}
class Box[T] {
    var Item int32 = 1
}
func Run(ref a Box[C]?, ref b Box[C?]?) int32 {
    if a == nil { return 0 }
    b = nil
    return a.Item
}
func Main() {
    var x Box[C]? = Box[C]()
    Console.WriteLine(Run(ref x, ref x))
}`, "GS0158@9:14 GS0612@13:34", "reject", "", ""}
            yield []object{"h9_nested_type_parameter_by_ref_parameters_overlap", `class C {
}
class Box[T] {
    var Item int32 = 1
}
func Run[T](ref a Box[(T, int32)]?, ref b Box[(C, int32)]?) int32 {
    if a == nil { return 0 }
    b = nil
    return a.Item
}
func Main() {
    var x Box[(C, int32)]? = Box[(C, int32)]()
    Console.WriteLine(Run[C](ref x, ref x))
}`, "GS0158@9:14", "reject", "", ""}
            yield []object{"h10_tuple_by_ref_parameter_overlaps_element", `class C {
    var Value int32 = 1
}
func Run(ref a C?, ref whole (C?, int32)) int32 {
    if a == nil { return 0 }
    whole = (nil, 0)
    return a.Value
}
func Main() {
    var element C? = C{}
    var t (C?, int32) = (C{}, 1)
    Console.WriteLine(Run(ref element, ref t))
}`, "GS0158@7:14", "reject", "", ""}
            yield []object{"h11_enclosing_type_argument_by_ref_parameters_overlap", `class Outer[T] {
    class Inner {
        var Item int32 = 1
    }
}
func Run(ref a Outer[string].Inner?, ref b Outer[string?].Inner?) int32 {
    if a == nil { return 0 }
    b = nil
    return a.Item
}
func Main() {
    var x Outer[string].Inner? = Outer[string].Inner()
    Console.WriteLine(Run(ref x, ref x))
}`, "GS0158@9:14 GS0612@13:34", "reject", "", ""}
            yield []object{"h12_conditional_out_argument_of_imported_call", `import System.Collections.Generic
class C {
    var Value int32 = 1
}
func Run(ref a C?, flag bool) int32 {
    if a == nil { return 0 }
    let d = Dictionary[string, C?]()
    d.TryGetValue("missing", out flag ? a : a)
    return a.Value
}
func Main() {
    var x C? = C{}
    Console.WriteLine(Run(ref x, true))
}`, "GS0158@9:14", "reject", "", ""}
            yield []object{"h13_indexer_setter_clears_aliased_member", `class C {
    var Value int32 = 1
}
class Box {
    var Field C? = C{}
    prop this[i int32] int32 {
        get -> 0
        set { Field = nil }
    }
}
func Run(ref a C?, box Box) int32 {
    if a == nil { return 0 }
    box[0] = 1
    return a.Value
}
func Main() {
    let box = Box()
    Console.WriteLine(Run(ref box.Field, box))
}`, "GS0158@14:14", "reject", "", ""}
            yield []object{"h14_null_conditional_receiver_repeats_ref_argument", `class C {
    var Value int32 = 1
    func Clear(ref target C?) { target = nil }
}
func Run(ref a C?, ref b C?) int32 {
    if a == nil { return 0 }
    b?.Clear(ref b)
    return a.Value
}
func Main() {
    var v C? = C{}
    Console.WriteLine(Run(ref v, ref v))
}`, "GS0158@8:14", "reject", "", ""}
            yield []object{"h15_ref_local_alias_repeats_ref_argument", `class C {
    var Value int32 = 1
}
func Clear2(ref x C?, ref y C?) { x = nil }
func Run(ref a C?, ref b C?) int32 {
    if a == nil { return 0 }
    let ref c C? = b
    Clear2(ref b, ref c)
    return a.Value
}
func Main() {
    var v C? = C{}
    Console.WriteLine(Run(ref v, ref v))
}`, "GS0158@9:14", "reject", "", ""}
            yield []object{"h16_ref_local_alias_passed_twice", `class C {
    var Value int32 = 1
}
func Clear2(ref x C?, ref y C?) { x = nil }
func Run(ref a C?, ref b C?) int32 {
    if a == nil { return 0 }
    let ref c C? = b
    Clear2(ref c, ref c)
    return a.Value
}
func Main() {
    var v C? = C{}
    Console.WriteLine(Run(ref v, ref v))
}`, "GS0158@9:14", "reject", "", ""}
            yield []object{"h17_conditional_ref_argument_of_imported_call", `import System.Threading
class C {
    var Value int32 = 1
}
func Run(ref a C?, flag bool) int32 {
    if a == nil { return 0 }
    Interlocked.Exchange[C?](ref flag ? a : a, nil)
    return a.Value
}
func Main() {
    var x C? = C{}
    Console.WriteLine(Run(ref x, true))
}`, "GS0158@8:14", "reject", "", ""}
            yield []object{"out-alias_out_ref_alias", `class C { func M() { } }
func Run(out c C?, ref alias C?) {
    c = C()
    if c != nil {
        for var i = 0; i < 2; i++ {
            c.M()
            c = C()
            alias = nil
        }
    }
}
func Main() {
    var x C? = nil
    Run(out x, ref x)
}`, "GS0159@6:15", "reject", "", ""}
            yield []object{"h1_assign_in_exiting_branch_new_fact", `func Get() string? { return nil }
func Run() int32 {
    var t = Get()
    if t == nil {
        t = "x"
        return 1
    }
    return t.Length
}
func Main() { Console.WriteLine(Run()) }`, "", "run", "1", ""}
            yield []object{"h2_call_in_exiting_branch_member_path", `open class Animal { var Name string = "" }
class Dog : Animal { func Bark() string { return "woof" } }
class Box {
    let Pet Animal?
    init(p Animal?) { Pet = p }
}
func Log() { }
func Run(b Box) string {
    if b.Pet is Dog { /* Only the condition affects the tested path. */
    } else {
        Log()
        return ""
    }
    return b.Pet.Bark()
}
func Main() { Console.WriteLine(Run(Box(Dog()))) }`, "", "run", "woof", ""}
            yield []object{"h3_call_in_condition_before_fact", `open class Animal { var Name string = "" }
class Dog : Animal { func Bark() string { return "woof" } }
class Box {
    let Pet Animal?
    init(p Animal?) { Pet = p }
}
func Ready() bool { return true }
func Run(b Box) string {
    if Ready() && b.Pet is Dog { /* Only the condition affects the tested path. */
    } else {
        return ""
    }
    return b.Pet.Bark()
}
func Main() { Console.WriteLine(Run(Box(Dog()))) }`, "", "run", "woof", ""}
            yield []object{"h4_call_in_then_branch_member_path", `open class Animal { var Name string = "" }
class Dog : Animal { func Bark() string { return "woof" } }
class Box {
    let Pet Animal?
    init(p Animal?) { Pet = p }
}
func Log() { }
func Run(b Box) string {
    if b.Pet is Dog {
        Log()
    } else {
        return ""
    }
    return b.Pet.Bark()
}
func Main() { Console.WriteLine(Run(Box(Dog()))) }`, "GS0159@14:18", "reject", "", ""}
            yield []object{"h5_strengthening_gain", `open class Animal { var Name string = "a" }
class Dog : Animal { func Bark() string { return "woof" } }
func Run(x Animal?) string {
    if x == nil { return "" }
    if x is Dog { /* Only the condition affects the tested path. */
    } else {
        return ""
    }
    return x.Bark()
}
func Main() { Console.WriteLine(Run(Dog())) }`, "", "run", "woof", ""}
            yield []object{"j1_else_if_chain_nary_join", `open class Animal { var Name string = "a" }
class Dog : Animal { }
class Cat : Animal { }
func Run(x object?, k int32) string {
    if k == 0 {
        if x !is Animal { return "" }
    } else if k == 1 {
        if x !is Dog { return "" }
    } else {
        if x !is Cat { return "" }
    }
    return x.Name
}
func Main() { Console.WriteLine(Run(Dog(), 1)) }`, "", "run", "a", ""}
            yield []object{"h6_call_in_condition_kills_entry_member_path", `open class Animal { var Name string = "a" }
class Box {
    let Pet Animal?
    init(p Animal?) { Pet = p }
}
func Ready() bool { return true }
func Run(b Box) string {
    if b.Pet == nil { return "" }
    if Ready() { /* Only the condition affects the tested path. */
    } else {
        return ""
    }
    return b.Pet.Name
}
func Main() { Console.WriteLine(Run(Box(Animal()))) }`, "GS0158@13:18", "reject", "", "R14 (the condition call kills; stays rejected)"}
            yield []object{"k1_legacy_lift_keeps_the_stronger_join", `open class Animal { var Name string = "a" }
class Dog : Animal { func Bark() string { return "woof" } }
func Run(a Animal, c bool) string {
    var x Animal? = a
    if c {
        if x !is Dog { return "" }
    } else {
        if x !is Dog { return "" }
    }
    return x.Bark()
}
func Main() { Console.WriteLine(Run(Dog(), true)) }`, "", "run", "woof", ""}
            yield []object{"k2_header_write_before_branch_read", `func Get() string? { return "a" }
func Clear(ref s string?) bool {
    s = nil
    return true
}
func Run() int32 {
    var s string? = Get()
    if s == nil { return 0 }
    if Clear(ref s) {
        return s.Length
    }
    return 0
}
func Main() { Console.WriteLine(Run()) }`, "GS0158@10:18", "reject", "", "R18 (#5534, #5249): header effects before the branches; threw NullReferenceException before"}
            yield []object{"h7_getter_in_exiting_branch_kills_member_path", `open class Animal { var Name string = "a" }
class Dog : Animal { func Bark() string { return "woof" } }
class Box {
    let Pet Animal?
    prop Count int32 -> 1
    init(p Animal?) { Pet = p }
}
func Run(b Box) string {
    if b.Pet is Dog { /* Only the condition affects the tested path. */
    } else {
        let n = b.Count
        return ""
    }
    return b.Pet.Bark()
}
func Main() { Console.WriteLine(Run(Box(Dog()))) }`, "", "run", "woof", ""}
            yield []object{"l1_condition_call_kills_alias_fact", `class C {
    var Value int32 = 1
}
func Clear(xs []C?) bool {
    xs[0] = nil
    return true
}
func Run(ref a C?, xs []C?) int32 {
    if a != nil && Clear(xs) { /* Only the condition affects the tested path. */
    } else {
        return 0
    }
    return a.Value
}
func Main() {
    var xs = []C?{C{}}
    Console.WriteLine(Run(ref xs[0], xs))
}`, "GS0158@13:14", "reject", "", ""}
            yield []object{"m1_unrelated_interface_refinement", `interface IA {
    func Id() string;
}
interface IB {
    func Extra() string;
}
class Both : IA, IB {
    func Id() string { return "id" }
    func Extra() string { return "extra" }
}
func Run(x IA?) string {
    if x == nil { return "" }
    if x is IB { /* Only the condition affects the tested path. */
    } else {
        return ""
    }
    return x.Extra()
}
func Main() { Console.WriteLine(Run(Both())) }`, "", "run", "extra", ""}
            yield []object{"h3b_unknown_call_in_condition_before_fact", `open class Animal { var Name string = "a" }
class Dog : Animal { func Bark() string { return "woof" } }
class Box {
    let Pet Animal?
    init(p Animal?) { Pet = p }
}
func Run(b Box) string {
    let ready = func() bool { return true }
    if ready() && b.Pet is Dog { /* Only the condition affects the tested path. */
    } else {
        return ""
    }
    return b.Pet.Bark()
}
func Main() { Console.WriteLine(Run(Box(Dog()))) }`, "", "run", "woof", ""}
            yield []object{"l2_condition_call_kills_member_path_on_alias", `class Pet { var Name string = "a" }
class Box {
    let Pet Pet?
    init(p Pet?) { Pet = p }
}
func Clear(xs []Box) bool {
    xs[0] = Box(nil)
    return true
}
func Run(ref b Box, xs []Box) string {
    if b.Pet != nil && Clear(xs) { /* Only the condition affects the tested path. */
    } else {
        return ""
    }
    return b.Pet.Name
}
func Main() {
    var xs = []Box{Box(Pet())}
    Console.WriteLine(Run(ref xs[0], xs))
}`, "GS0158@15:18", "reject", "", ""}
            yield []object{"n2_5130_sibling_type_refinement", `open class Animal { }
class Dog : Animal { func Bark() string { return "woof" } }
func Run(x Animal?, flag bool) string {
    if x == nil { return "" }
    if flag {
        if x !is Dog { return "" }
    } else {
        return x.Bark()
    }
    return ""
}
func Main() { Console.WriteLine(Run(Animal{}, false)) }`, "GS0159@8:18", "reject", "", ""}
            yield []object{"n3_5130_nullable_widening_unbraced_call", `import System.Collections.Generic
func Run(dict Dictionary[string, string], flag bool) int32 {
    var value string = ""
    if !dict.TryGetValue("key", &value) {
        if flag dict.TryGetValue("other", &value)
        return value.Length
    }
    return 0
}
func Main() { Console.WriteLine(Run(Dictionary[string, string](), true)) }`, "GS0158@6:22", "reject", "", ""}
            yield []object{"n4_5130_nullable_widening_switch_prefix", `import System.Collections.Generic
func Run(dict Dictionary[string, string]) int32 {
    var value string = ""
    if dict.TryGetValue("key", &value) { return 0 }
    switch dict.TryGetValue("other", &value) {
        case true { break }
        case false { break }
    }
    return value.Length
}
func Main() { Console.WriteLine(Run(Dictionary[string, string]())) }`, "GS0158@9:18", "reject", "", ""}
            yield []object{"n5_5130_nullable_widening_switch_cleanup", `import System.Collections.Generic
func Run(dict Dictionary[string, string], flag bool) int32 {
    var value string = ""
    if dict.TryGetValue("key", &value) { return 0 }
    let clear = func() { dict.TryGetValue("other", &value) }
    switch flag {
        case true {
            defer clear()
            break
        }
        case false { return 0 }
    }
    return value.Length
}
func Main() { Console.WriteLine(Run(Dictionary[string, string](), true)) }`, "GS0158@13:18", "reject", "", ""}
            yield []object{"n6_5130_labeled_branch_entry", `func Run(jump bool) int32 {
    var x string? = nil
    if jump { goto L }
    if x == nil { return 0 } else L: { }
    return x.Length
}
func Main() { Console.WriteLine(Run(true)) }`, "GS0158@5:14", "reject", "", ""}
            yield []object{"n7_5130_else_if_caller_owned_condition", `class C { var Value int32 = 1 }
func Clear(values []C?) bool {
    values[0] = nil
    return true
}
func Run(ref value C?, values []C?, skip bool) int32 {
    if skip { return 0 } else if value != nil && Clear(values) { /* Only the condition affects the tested path. */ } else { return 0 }
    return value.Value
}
func Main() {
    var values = []C?{C{}}
    Console.WriteLine(Run(ref values[0], values, false))
}`, "GS0158@8:18", "reject", "", ""}
            yield []object{"n8_5130_noop_finally_keeps_stronger_fact", `open class Animal { }
class Dog : Animal { func Bark() string { return "woof" } }
func Run(x Animal?) string {
    if x == nil { return "" }
    try {
        if x !is Dog { return "" }
    } finally { /* This finally leaves the tested state unchanged. */ }
    return x.Bark()
}
func Main() { Console.WriteLine(Run(Dog{})) }`, "", "run", "woof", ""}
            yield []object{
                "n11_5130_internal_if_let_labels_keep_normal_exits",
                `func Run(flag bool, s string?, t string?) int32 {
    var text string? = nil
    if flag {
        if let a = s, let b = t { /* Only the condition affects the tested path. */ } else { /* This path leaves the tested state unchanged. */ }
    } else { text = "ok" }
    return text.Length
}
func Main() { Console.WriteLine(Run(true, "s", "t")) }`,
                "GS0158@6:17",
                "reject",
                "",
                ""
            }
            yield []object{"n12_5130_expression_label_does_not_restore_entry", `func Run(jump bool) {
    var x string? = nil
    if jump { goto L }
    if x == nil { return } else let unused = ({
        L: var marker = 0
        0
    })
    Console.WriteLine(x.Length)
}
func Main() { Run(true) }`, "GS0636@3:20 GS0158@8:25", "reject", "", ""}
            yield []object{"n9_5130_finally_discharges_nullable_widening", `import System.Collections.Generic
func Run(dict Dictionary[string, string]) int32 {
    var value string = ""
    if dict.TryGetValue("key", &value) { return 0 }
    try { } finally { value = "safe" }
    return value.Length
}
func Main() { Console.WriteLine(Run(Dictionary[string, string]())) }`, "", "run", "4", ""}
            yield []object{"n10_5130_nil_recheck_keeps_stronger_fact", `open class Animal { }
class Dog : Animal { func Bark() string { return "woof" } }
func Run(x Animal?) string {
    if x !is Dog { return "" }
    if x != nil { /* Only the condition affects the tested path. */ }
    if x == nil { /* Only the condition affects the tested path. */ }
    return x.Bark()
}
func Main() { Console.WriteLine(Run(Dog{})) }`, "", "run", "woof", ""}
            yield []object{"n1_boxed_value_type_test", `func Run(x object?) int32 {
    if x == nil { return 0 }
    if x is int32 { /* Only the condition affects the tested path. */
    } else {
        return 0
    }
    return x
}
func Main() { Console.WriteLine(Run(5)) }`, "", "run", "5", ""}
            yield []object{"o1_callback_after_test_replaces_root", `class Pet { var Name string = "a" }
class Box {
    let Pet Pet?
    init(p Pet?) { Pet = p }
}
func Run() string {
    var b = Box(Pet())
    let clear = func() bool {
        b = Box(nil)
        return true
    }
    if b.Pet != nil && clear() { /* Only the condition affects the tested path. */
    } else {
        return ""
    }
    return b.Pet.Name
}
func Main() { Console.WriteLine(Run()) }`, "GS0158@16:18", "reject", "", ""}
            yield []object{"o2_callback_in_or_arm_replaces_root", `class Pet { var Name string = "a" }
class Box {
    let Pet Pet?
    init(p Pet?) { Pet = p }
}
func Run() string {
    var b = Box(Pet())
    let clear = func() bool {
        b = Box(nil)
        return false
    }
    if b.Pet == nil || clear() {
        return ""
    }
    return b.Pet.Name
}
func Main() { Console.WriteLine(Run()) }`, "GS0158@15:18", "reject", "", ""}
            yield []object{"o3_callback_in_else_if_replaces_root", `class Pet { var Name string = "a" }
class Box {
    let Pet Pet?
    init(p Pet?) { Pet = p }
}
func Run(c bool) string {
    var b = Box(Pet())
    let clear = func() bool {
        b = Box(nil)
        return true
    }
    if c {
        return ""
    } else if b.Pet != nil && clear() { /* Only the condition affects the tested path. */
    } else {
        return ""
    }
    return b.Pet.Name
}
func Main() { Console.WriteLine(Run(false)) }`, "GS0158@18:18", "reject", "", ""}
            yield []object{"o4_stored_callback_run_by_named_function", `import System.Collections.Generic
class Pet { var Name string = "a" }
class Box {
    let Pet Pet?
    init(p Pet?) { Pet = p }
}
func Fire(hs List[() -> bool]) bool {
    for h in hs { h() }
    return true
}
func Run() string {
    var b = Box(Pet())
    let handlers = List[() -> bool]()
    handlers.Add(func() bool {
        b = Box(nil)
        return true
    })
    if b.Pet != nil && Fire(handlers) { /* Only the condition affects the tested path. */
    } else {
        return ""
    }
    return b.Pet.Name
}
func Main() { Console.WriteLine(Run()) }`, "GS0158@22:18", "reject", "", ""}
            yield []object{"o5_callback_literal_passed_to_named_function", `class Pet { var Name string = "a" }
class Box {
    let Pet Pet?
    init(p Pet?) { Pet = p }
}
func Use(f () -> bool) bool { return f() }
func Run() string {
    var b = Box(Pet())
    if b.Pet != nil && Use(func() bool {
        b = Box(nil)
        return true
    }) { /* Only the condition affects the tested path. */
    } else {
        return ""
    }
    return b.Pet.Name
}
func Main() { Console.WriteLine(Run()) }`, "GS0158@16:18", "reject", "", ""}
            yield []object{"o6_callback_run_through_another_callback", `class Pet { var Name string = "a" }
class Box {
    let Pet Pet?
    init(p Pet?) { Pet = p }
}
func Run() string {
    var b = Box(Pet())
    let clear = func() bool {
        b = Box(nil)
        return true
    }
    let again = func() bool { return clear() }
    if b.Pet != nil && again() { /* Only the condition affects the tested path. */
    } else {
        return ""
    }
    return b.Pet.Name
}
func Main() { Console.WriteLine(Run()) }`, "GS0158@17:18", "reject", "", ""}
            yield []object{"o7_root_never_assigned_by_a_closure_keeps_the_fact", `import System.Collections.Generic
class Pet { var Name string = "a" }
class Box {
    let Pet Pet?
    init(p Pet?) { Pet = p }
}
func Fire(hs List[() -> bool]) bool {
    for h in hs { h() }
    return true
}
func Run() string {
    var b = Box(Pet())
    let handlers = List[() -> bool]()
    handlers.Add(func() bool { return true })
    if b.Pet != nil && Fire(handlers) { /* Only the condition affects the tested path. */
    } else {
        return ""
    }
    return b.Pet.Name
}
func Main() { Console.WriteLine(Run()) }`, "", "run", "a", ""}
            yield []object{"i1_5206_type_test_against_unrelated_interface", `interface IInit {
    func Init();
}
class Plain {
    var Ready bool = false
}
class Setup : IInit {
    var Ready bool = false
    func Init() { Ready = true }
}
func Make[T class init()]() T {
    var settings T? = nil
    settings = T()
    if settings is IInit init {
        init.Init()
    }
    return settings
}
func Main() {
    Console.WriteLine(Make[Plain]().Ready)
    Console.WriteLine(Make[Setup]().Ready)
}`, "", "run", "False|True", ""}
            yield []object{"i2_5206_goto_join_keeps_declared_type", `interface IInit {
    func Init();
}
class Setup : IInit {
    var Ready bool = false
    func Init() { Ready = true }
}
func Make[T class init()](k int32) T {
    var settings T? = nil
    settings = T()
    if k == 0 {
        if settings is IInit init {
            init.Init()
            goto Done
        }
    }
Done:
    return settings
}
func Main() { Console.WriteLine(Make[Setup](0).Ready) }`, "", "run", "True", ""}
            yield []object{"q1_goto_hidden_member", `import System
open class Animal {
    prop Name string -> "animal"
}
class Dog : Animal {
    prop Name string -> "dog"
}
func Run(n int32) string {
    var x Animal = Dog{}
    var last = ""
    var i = 0
    if x is Dog {
        Again:
        last = last + x.Name + ","
        x = Animal{}
        i++
        if i < n { goto Again }
    }
    return last
}
func Main() { Console.WriteLine(Run(2)) }`, "", "run", "animal,animal,", "ADR-0213 R8 (b) (L2)"}
            yield []object{"q2_goto_gs0536", `import System
func Get() string? { return "xy" }
func Run(n int32) int32 {
    var s string? = "abc"
    var i = 0
    if s == nil { return 0 }
    Again:
    i = i + s!!.Length
    s = nil
    if i < n {
        s = Get()
        goto Again
    }
    return i
}
func Main() { Console.WriteLine(Run(5)) }`, "", "run", "5", "ADR-0213 R8 (d) (L2)"}
            yield []object{"q3_loop_escaped_closure", `import System
class C {
    var Value int32 = 1
}
class Holder {
    var Callback () -> void
}
func Wrapper(h Holder) { h.Callback() }
func Run() int32 {
    var x C? = C{}
    let h = Holder{}
    h.Callback = func() { x = nil }
    if x == nil { return 0 }
    var total = 0
    for var i = 0; i < 2; i++ {
        total += x.Value
        Wrapper(h)
    }
    return total
}
func Main() { Console.WriteLine(Run()) }`, "GS0129@16:15 GS0158@16:20", "reject", "", "ADR-0213 R7 (c) (L1)"}
            yield []object{"q4_shadow_let_in_loop", `import System
func Get() string? { return "xy" }
func Consume(n int32) { }
func Run(n int32) int32 {
    var s string? = "abc"
    if s == nil { return 0 }
    for var i = 0; i < n; i++ {
        let s string? = Get()
        if s == nil { continue }
        Consume(s.Length)
    }
    return s.Length
}
func Main() { Console.WriteLine(Run(2)) }`, "", "run", "3", ""}
            yield []object{"q5a_source_getter_in_loop", `import System
class Pet {
    prop Name string -> "rex"
}
class Box {
    let Pet Pet?
    init(pet Pet?) { Pet = pet }
}
class Counter {
    var hits int32 = 0
    prop Count int32 {
        get {
            hits++
            return hits
        }
    }
}
func Consume(n int32) { }
func Run(b Box, x Counter, n int32) int32 {
    if b.Pet == nil { return 0 }
    var total = 0
    for var i = 0; i < n; i++ {
        Consume(x.Count)
        total = total + b.Pet.Name.Length
    }
    return total
}
func Main() { Console.WriteLine(Run(Box(Pet()), Counter(), 2)) }`, "GS0158@24:31", "reject", "", ""}
            yield []object{"q5b_imported_getter_in_loop", `import System
import System.Text
class Pet {
    prop Name string -> "rex"
}
class Box {
    let Pet Pet?
    init(pet Pet?) { Pet = pet }
}
func Consume(n int32) { }
func Run(b Box, sb StringBuilder, n int32) int32 {
    if b.Pet == nil { return 0 }
    var total = 0
    for var i = 0; i < n; i++ {
        Consume(sb.Length)
        total = total + b.Pet.Name.Length
    }
    return total
}
func Main() { Console.WriteLine(Run(Box(Pet()), StringBuilder(), 2)) }`, "GS0158@16:31", "reject", "", ""}
            yield []object{"q5c_imported_getter_closure_root", `import System
import System.Text
class C {
    var Value int32 = 1
}
func Run(sb StringBuilder, n int32) int32 {
    var x C? = C{}
    let clear = func() { x = nil }
    if x == nil { return 0 }
    var total = 0
    for var i = 0; i < n; i++ {
        let len = sb.Length
        total = total + x.Value + len
    }
    clear()
    return total
}
func Main() { Console.WriteLine(Run(StringBuilder(), 2)) }`, "", "run", "2", "ADR-0213 W5 (#5549)"}
            yield []object{"q5d_hidden_field_getter", `import System
class C {
    var Value int32 = 1
}
open class Base {
    var Count int32 = 1
}
class Derived : Base {
    let clear () -> void
    init(c () -> void) { clear = c }
    prop Count int32 {
        get {
            clear()
            return 0
        }
    }
}
func Run(n int32) int32 {
    var x C? = C{}
    let clear = func() { x = nil }
    let b Base = Derived(clear)
    if x == nil { return 0 }
    var total = 0
    for var i = 0; i < n; i++ {
        total = total + x.Value
        if b is Derived {
            let c = b.Count
            total = total + c
        }
    }
    return total
}
func Main() { Console.WriteLine(Run(2)) }`, "GS0158@25:27", "reject", "", "ADR-0213 R7 (e) (L1)"}
            yield []object{"q6_forward_goto_into_loop", `import System
func Get() string? { return nil }
func Run(skip bool) int32 {
    var s string? = Get()
    var count = 0
    if skip { goto Inside }
    if s == nil { return 0 }
    while count < 3 && s.Length < 9 {
        Inside:
        count++
    }
    return count
}
func Main() { Console.WriteLine(Run(true)) }`, "GS0158@8:26", "reject", "", "ADR-0213 J6 (L2)"}
            yield []object{"q7_while_exit_state", `import System
func Next(s string) string? { return if s.Length > 3 { nil } else { s + "a" } }
func Run(c bool) int32 {
    var s string? = "a"
    while s != nil {
        if c { break }
        s = Next(s)
    }
    return s.Length
}
func Main() { Console.WriteLine(Run(false)) }`, "GS0158@9:14", "reject", "", ""}
            yield []object{"q8_do_while", `import System
func Next(s string) string? { return if s.Length > 3 { nil } else { s + "a" } }
func Run() int32 {
    var s string? = "a"
    if s == nil { return 0 }
    var n = 0
    do {
        n = n + s.Length
        s = Next(s)
    } while n < 10
    return n
}
func Main() { Console.WriteLine(Run()) }`, "GS0158@8:19 GS0154@9:18", "reject", "", ""}
            yield []object{"q9_loop_in_goto_span", `import System
func Get() string? { return "xy" }
func Run(n int32) int32 {
    var s string? = "abc"
    var i = 0
    if s == nil { return 0 }
    Again:
    i = i + s.Length
    for var k = 0; k < 2; k++ {
        s = nil
    }
    s = Get()
    if i < n { goto Again }
    return i
}
func Main() { Console.WriteLine(Run(5)) }`, "GS0158@8:15", "reject", "", ""}
            yield []object{"q10_intra_try_backward_goto", `import System
func Run(n int32) int32 {
    var s string? = "abc"
    var i = 0
    if s == nil { return 0 }
    try {
        Again:
        i = i + s.Length
        s = nil
        if i < n { goto Again }
    } finally {
        return i
    }
}
func Main() { Console.WriteLine(Run(5)) }`, "GS0158@8:19", "reject", "", "ADR-0213 section 11 (L2)"}
            yield []object{"q11_backward_goto_into_loop", `import System
func Run(n int32) int32 {
    var s string? = "abc"
    var i = 0
    var count = 0
    if s == nil { return 0 }
    while count < 3 && s.Length < 9 {
        Inside:
        count++
        i++
    }
    s = nil
    if i < n { goto Inside }
    return i
}
func Main() { Console.WriteLine(Run(5)) }`, "GS0158@7:26", "reject", "", "ADR-0213 section 11 (L2)"}
            yield []object{"q12_exit_gain", `import System
func Get(c bool) string? { return if c { nil } else { "ab" } }
func Run(c bool) int32 {
    var s string? = Get(c)
    while s == nil {
        s = "ok"
    }
    return s.Length
}
func Main() { Console.WriteLine(Run(true)) }`, "", "run", "2", "ADR-0213 R7 (f) (L1)"}
            yield []object{"q13_exit_gain_bang", `import System
func Get(c bool) string? { return if c { nil } else { "ab" } }
func Run(c bool) int32 {
    var s string? = Get(c)
    while s == nil {
        s = "ok"
    }
    return s!!.Length
}
func Main() { Console.WriteLine(Run(true)) }`, "GS0536@8:13", "run", "2", "ADR-0213 R7 (f) (L1)"}
            yield []object{"q14_enclosing_filter_reenters_loop", `import System
func Clear(ref s string?) bool {
    s = nil
    return true
}
func Run() int32 {
    var s string? = "abc"
    var n = 0
    if s == nil { return 0 }
    try {
        while s.Length > 0 && n < 2 {
            n++
            try {
                try {
                    throw FormatException("f")
                } finally {
                    throw InvalidOperationException("g")
                }
            } catch (InvalidOperationException) { /* This handler leaves the tested state unchanged. */
            }
        }
    } catch (FormatException) when Clear(ref s) {
        return -1
    }
    return n
}
func Main() { Console.WriteLine(Run()) }`, "GS0158@11:17", "reject", "", "#5315, ADR-0213 W8 (L1)"}
            yield []object{"q14b_filter_write_reenters_loop_retested", `import System
func Clear(ref s string?) bool {
    s = nil
    return true
}
func Run() int32 {
    var s string? = "abc"
    var n = 0
    if s == nil { return 0 }
    try {
        while s != nil && s.Length > 0 && n < 2 {
            n++
            try {
                try {
                    throw FormatException("f")
                } finally {
                    throw InvalidOperationException("g")
                }
            } catch (InvalidOperationException) { /* This handler leaves the tested state unchanged. */
            }
        }
    } catch (FormatException) when Clear(ref s) {
        return -1
    }
    return n
}
func Main() { Console.WriteLine(Run()) }`, "", "run", "1", "#5315, ADR-0213 W8 (L1)"}
            yield []object{"q1_5456_closure_own_local_survives_unknown_callable", `import System

class Rec {
    var Id string = "a"
}
func Find() Rec? { return Rec{} }
func Pick() () -> void { return func() { } }
func Run(c () -> void) { c() }
func Main() {
    Run(() -> {
        var hit Rec? = nil
        hit = Find()
        if hit == nil { return }
        let f = Pick()
        f()
        Console.WriteLine(hit.Id)
    })
}`, "", "run", "a", ""}
            yield []object{"q2_5456_nested_closure_assigns_enclosing_closure_local", `import System

class Rec {
    var Id string = "a"
}
func Find() Rec? { return Rec{} }
func Pick(g () -> void) () -> void { return g }
func Run(c () -> void) { c() }
func Main() {
    Run(() -> {
        var hit Rec? = nil
        hit = Find()
        let clear = func() { hit = nil }
        if hit == nil { return }
        let f = Pick(clear)
        f()
        Console.WriteLine(hit.Id)
    })
}`, "GS0158@17:31", "reject", "", ""}
            yield []object{"q3_5456_closure_own_local_in_nested_block_survives_unknown_callable", `import System

class Rec {
    var Id string = "a"
}
func Find() Rec? { return Rec{} }
func Pick() () -> void { return func() { } }
func Run(c () -> void) { c() }
func Main() {
    Run(() -> {
        for var i = 0; i < 1; i++ {
            var hit Rec? = nil
            hit = Find()
            if hit == nil { return }
            let f = Pick()
            f()
            Console.WriteLine(hit.Id)
        }
    })
}`, "", "run", "a", ""}
            yield []object{"q4_5456_initializer_write_names_the_enclosing_variable", `import System

class Rec {
    var Id string = "a"
}
func Find() Rec? { return Rec{} }
func Pick(g () -> void) () -> void { return g }
func Main() {
    var hit Rec? = Find()
    let clear = func() {
        var hit Rec? = (hit = nil)
    }
    if hit == nil { return }
    let f = Pick(clear)
    f()
    Console.WriteLine(hit.Id)
}`, "GS0158@16:27", "reject", "", ""}
            yield []object{"q5_5456_do_condition_is_outside_the_body_declaration", `import System

class Rec {
    var Id string = "a"
}
func Find() Rec? { return Rec{} }
func Pick(g () -> void) () -> void { return g }
func Main() {
    var hit Rec? = Find()
    let clear = func() {
        do var hit Rec? = nil while (hit = nil) != nil
    }
    if hit == nil { return }
    let f = Pick(clear)
    f()
    Console.WriteLine(hit.Id)
}`, "GS0158@16:27", "reject", "", ""}
            yield []object{"p1_5237_escaped_closure_run_by_declared_function", `import System

class C {
    var Value int32 = 1
}
class Holder {
    var Callback () -> void
}
func Wrapper(h Holder) {
    h.Callback()
}
func Run() int32 {
    var x C? = C{}
    let h = Holder{}
    h.Callback = func() { x = nil }
    if x == nil { return 0 }
    Wrapper(h)
    return x.Value
}
func Main() { Console.WriteLine(Run()) }`, "GS0158@18:14", "reject", "", "R15"}
            yield []object{"p2_5237_loop_form_escaped_closure", `import System
class C {
    var Value int32 = 1
}
class Holder {
    var Callback () -> void
}
func Wrapper(h Holder) { h.Callback() }
func Run() int32 {
    var x C? = C{}
    let h = Holder{}
    h.Callback = func() { x = nil }
    if x == nil { return 0 }
    var total = 0
    for var i = 0; i < 2; i++ {
        Console.WriteLine(x.Value)
        total++
        Wrapper(h)
    }
    return total
}
func Main() { Console.WriteLine(Run()) }`, "GS0158@16:29", "reject", "", "R15"}
            yield []object{"p3_5237_root_no_closure_assigns_keeps_the_fact", `import System
class C {
    var Value int32 = 1
}
class Holder {
    var Callback () -> void
}
func Wrapper(h Holder) {
    h.Callback()
}
func Run() int32 {
    var x C? = C{}
    var y C? = C{}
    let h = Holder{}
    h.Callback = func() { y = nil }
    if x == nil { return 0 }
    Wrapper(h)
    return x.Value
}
func Main() { Console.WriteLine(Run()) }`, "", "run", "1", "R15"}
            yield []object{"p4_5237_base_class_call", `import System

class C {
    var Value int32 = 1
}
class Holder {
    var Callback () -> void
}
open class Base {
    func Wrapper(h Holder) {
        h.Callback()
    }
}
class Derived : Base {
    func Run() int32 {
        var x C? = C{}
        let h = Holder{}
        h.Callback = func() { x = nil }
        if x == nil { return 0 }
        base.Wrapper(h)
        return x.Value
    }
}
func Main() { Console.WriteLine(Derived().Run()) }`, "GS0158@21:18", "reject", "", "R15"}
            yield []object{"p5_5237_imported_call_runs_registered_callback", `import System
import System.Threading

class C {
    var Value int32 = 1
}
func Run() int32 {
    var x C? = C{}
    let cts = CancellationTokenSource()
    cts.Token.Register(func() { x = nil })
    if x == nil { return 0 }
    cts.Cancel()
    return x.Value
}
func Main() { Console.WriteLine(Run()) }`, "GS0158@13:14", "reject", "", "R15"}
            yield []object{"p6_5237_ref_local_alias_of_closure_assigned_local", `import System

class C {
    var Value int32 = 1
}
class Holder {
    var Callback () -> void
}
func Wrapper(h Holder) {
    h.Callback()
}
func Run() int32 {
    var x C? = C{}
    let h = Holder{}
    h.Callback = func() { x = nil }
    let ref a C? = x
    if a == nil { return 0 }
    Wrapper(h)
    return a.Value
}
func Main() { Console.WriteLine(Run()) }`, "GS0158@19:14", "reject", "", "R15"}
            yield []object{"p7_5237_iterator_runs_escaped_closure", `import System
import System.Collections.Generic

class C {
    var Value int32 = 1
}
func Items(h () -> void) sequence[int32] {
    yield 1
    h()
    yield 2
}
func Run() int32 {
    var x C? = C{}
    let clear = func() { x = nil }
    let items = Items(clear)
    if x == nil { return 0 }
    var total = 0
    for v in items {
        total += v
    }
    return x.Value + total
}
func Main() { Console.WriteLine(Run()) }`, "GS0158@21:14", "reject", "", "R15"}
            yield []object{"p8_5237_call_replaces_a_closure_assigned_callable", `import System

class C {
    var Value int32 = 1
}
class Holder {
    var Callback () -> void
}
func Wrapper(h Holder) {
    h.Callback()
}
func Run(callback () -> void) int32 {
    var x C? = C{}
    var action = callback
    let h = Holder{}
    h.Callback = func() { action = func() { x = nil } }
    Wrapper(h)
    if x == nil { return 0 }
    action()
    return x.Value
}
func Main() { Console.WriteLine(Run(func() { })) }`, "GS0158@20:14", "reject", "", "R15"}
            yield []object{"p9_5237_explicit_invoke_of_an_external_callback_keeps_the_fact", `import System

class C {
    var Value int32 = 1
}
func Run(callback () -> void) int32 {
    var x C? = C{}
    let clear = func() { x = nil }
    if x == nil { return 0 }
    callback.Invoke()
    return x.Value
}
func Main() { Console.WriteLine(Run(func() { })) }`, "", "run", "1", "R15"}
            yield []object{"p10_5237_clr_constructor_enumerates_an_escaped_closure", `import System
import System.Collections.Generic

class C {
    var Value int32 = 1
}
func Items(h () -> void) sequence[int32] {
    yield 1
    h()
    yield 2
}
func Run() int32 {
    var x C? = C{}
    let clear = func() { x = nil }
    let items = Items(clear)
    if x == nil { return 0 }
    let list = List[int32](items)
    return x.Value + list.Count
}
func Main() { Console.WriteLine(Run()) }`, "GS0158@18:14", "reject", "", "R15"}
            yield []object{"p11_5237_type_parameter_construction_runs_a_constructor", `import System

class C {
    var Value int32 = 1
}
class Maker {
    init() {
        cleaner()
    }
}
func Run[T class init()]() int32 {
    var x C? = C{}
    cleaner = func() { x = nil }
    if x == nil { return 0 }
    let fresh = T{}
    return x.Value
}
var cleaner () -> void = func() { }
Console.WriteLine(Run[Maker]())`, "GS0158@16:14", "reject", "", "R15"}
            yield []object{"p12_5237_function_pointer_call_runs_an_escaped_closure", `import System

class C {
    var Value int32 = 1
}
func Wrapper() {
    cleaner()
}
unsafe func Run() int32 {
    var x C? = C{}
    cleaner = func() { x = nil }
    if x == nil { return 0 }
    let fp *func() = &Wrapper
    fp()
    return x.Value
}
var cleaner () -> void = func() { }
Console.WriteLine(Run())`, "GS0158@15:14", "reject", "", "R15"}
            yield []object{"p13_5237_interpolation_calls_to_string", `import System

class C {
    var Value int32 = 1
}
class Noisy {
    override func ToString() string {
        cleaner()
        return "n"
    }
}
func Run() int32 {
    var x C? = C{}
    cleaner = func() { x = nil }
    let n = Noisy{}
    if x == nil { return 0 }
    let text = "${n}"
    return x.Value + text.Length
}
var cleaner () -> void = func() { }
Console.WriteLine(Run())`, "GS0158@18:14", "reject", "", "R15"}
            yield []object{"p14_5237_condition_out_write_then_escaped_closure", `import System

class C {
    var Value int32 = 1
}
class Holder {
    var Callback () -> void
}
func Wrapper(h Holder) bool {
    h.Callback()
    return false
}
func TryGet(out x C?) bool {
    x = C{}
    return true
}
func Run() int32 {
    var x C? = nil
    let h = Holder{}
    h.Callback = func() { x = nil }
    if !TryGet(out x) || x == nil || Wrapper(h) { return 0 }
    return x.Value
}
func Main() { Console.WriteLine(Run()) }`, "GS0158@22:14", "reject", "", "R15"}
            yield []object{"p15_5237_condition_out_write_then_test_keeps_the_fact", `import System

class C {
    var Value int32 = 1
}
class Holder {
    var Callback () -> void
}
func Wrapper(h Holder) bool {
    h.Callback()
    return false
}
func TryGet(out x C?) bool {
    x = C{}
    return true
}
func Run() int32 {
    var x C? = nil
    let h = Holder{}
    h.Callback = func() { x = nil }
    if !TryGet(out x) || x == nil { return 0 }
    return x.Value
}
func Main() { Console.WriteLine(Run()) }`, "", "run", "1", "R15"}
            yield []object{"p16_5237_condition_call_reads_the_root_after_the_test", `import System

class C {
    var Value int32 = 1
}
class Holder {
    var Callback () -> void
}
func Wrapper(h Holder, c C?) bool {
    h.Callback()
    return false
}
func TryGet(out x C?) bool {
    x = C{}
    return true
}
func Run() int32 {
    var x C? = nil
    let h = Holder{}
    h.Callback = func() { x = nil }
    if !TryGet(out x) || x == nil || Wrapper(h, x) { return 0 }
    return x.Value
}
func Main() { Console.WriteLine(Run()) }`, "GS0158@22:14", "reject", "", "R15"}
            yield []object{"p17_5237_assignment_after_the_call_keeps_its_own_fact", `import System

func Make() string { return "abc" }
func Run() int32 {
    var x string? = nil
    let clear = func() { x = nil }
    try {
    } finally {
        x = Make()
    }
    return x.Length
}
func Main() { Console.WriteLine(Run()) }`, "", "run", "3", "R15"}
            yield []object{"r1_5483_static_block_only_construction", `import System

class C {
    var Value int32 = 1
}
class Trigger {
    shared {
        init { cleaner() }
    }
}
func Run() int32 {
    var x C? = C{}
    cleaner = func() { x = nil }
    if x == nil { return 0 }
    let t = Trigger{}
    return x.Value
}
var cleaner () -> void = func() { }
Console.WriteLine(Run())`, "GS0158@16:14", "reject", "", "R15"}
            yield []object{"r2_5483_static_block_call_syntax", `import System

class C {
    var Value int32 = 1
}
class Trigger {
    shared {
        init { cleaner() }
    }
}
func Run() int32 {
    var x C? = C{}
    cleaner = func() { x = nil }
    if x == nil { return 0 }
    let t = Trigger()
    return x.Value
}
var cleaner () -> void = func() { }
Console.WriteLine(Run())`, "GS0158@16:14", "reject", "", "R15"}
            yield []object{"r3_5483_static_block_in_base_class", `import System

class C {
    var Value int32 = 1
}
open class Base {
    shared {
        init { cleaner() }
    }
}
class Trigger : Base {
}
func Run() int32 {
    var x C? = C{}
    cleaner = func() { x = nil }
    if x == nil { return 0 }
    let t = Trigger{}
    return x.Value
}
var cleaner () -> void = func() { }
Console.WriteLine(Run())`, "GS0158@18:14", "reject", "", "R15"}
            yield []object{"r4_5483_static_block_of_generic_definition", `import System

class C {
    var Value int32 = 1
}
class Trigger[T] {
    shared {
        init { cleaner() }
    }
}
func Run() int32 {
    var x C? = C{}
    cleaner = func() { x = nil }
    if x == nil { return 0 }
    let t = Trigger[int32]{}
    return x.Value
}
var cleaner () -> void = func() { }
Console.WriteLine(Run())`, "GS0158@16:14", "reject", "", "R15"}
            yield []object{"r5_5483_static_block_of_value_type_literal_is_initobj", `import System

class C {
    var Value int32 = 1
}
struct Trigger {
    shared {
        init { cleaner() }
    }
}
func Run() int32 {
    var x C? = C{}
    cleaner = func() { x = nil }
    if x == nil { return 0 }
    let t = Trigger{}
    return x.Value
}
var cleaner () -> void = func() { }
Console.WriteLine(Run())`, "", "run", "1", "R15"}
            yield []object{"r6_5483_static_block_runs_a_mutable_global_writer", `import System

var text string? = nil
class Trigger {
    shared {
        init { text = nil }
    }
}
func Run() int32 {
    text = "safe"
    let t = Trigger{}
    return text.Length
}
Console.WriteLine(Run())`, "GS0158@12:17 GS0286@14:1", "reject", "", "R11"}
            yield []object{"r7_5483_shared_field_initializer_only_keeps_the_fact", `import System

class C {
    var Value int32 = 1
}
class Trigger {
    shared {
        var Count int32 = 5
    }
}
func Run() int32 {
    var x C? = C{}
    cleaner = func() { x = nil }
    if x == nil { return 0 }
    let t = Trigger{}
    return x.Value
}
var cleaner () -> void = func() { }
Console.WriteLine(Run())`, "", "run", "1", "R15"}
            yield []object{"r8_5483_type_without_initializers_keeps_the_fact", `import System

class C {
    var Value int32 = 1
}
class Trigger {
}
func Run() int32 {
    var x C? = C{}
    cleaner = func() { x = nil }
    if x == nil { return 0 }
    let t = Trigger{}
    return x.Value
}
var cleaner () -> void = func() { }
Console.WriteLine(Run())`, "", "run", "1", "R15"}
            yield []object{"r9_5483_static_block_type_not_constructed_keeps_the_fact", `import System

class C {
    var Value int32 = 1
}
class Trigger {
    shared {
        init { cleaner() }
    }
}
func Run() int32 {
    var x C? = C{}
    cleaner = func() { x = nil }
    if x == nil { return 0 }
    let t Trigger? = nil
    return x.Value
}
var cleaner () -> void = func() { }
Console.WriteLine(Run())`, "", "run", "1", "R15"}
            yield []object{"r10_5483_static_block_declared_after_the_use", `import System

class C {
    var Value int32 = 1
}
func Run() int32 {
    var x C? = C{}
    cleaner = func() { x = nil }
    if x == nil { return 0 }
    let t = Trigger{}
    return x.Value
}
class Trigger {
    shared {
        init { cleaner() }
    }
}
var cleaner () -> void = func() { }
Console.WriteLine(Run())`, "GS0158@11:14", "reject", "", "R15"}
            yield []object{"s01_5504_issue_field_read_R11", `import System

class C {
    var Value int32 = 1
}
class Trigger {
    shared {
        var Count int32 = 0
        const Max int32 = 3
        prop Auto int32 { get; set }
        init { cleaner() }
        func M() int32 -> 1
    }
}
func Run() int32 {
    if g == nil { return 0 }
    let n = Trigger.Count
    return g.Value
}
var g C? = C{}
var cleaner () -> void = func() { g = nil }
Console.WriteLine(Run())`, "GS0158@18:14", "reject", "", "R11"}
            yield []object{"s01_5504_issue_field_read_R15", `import System

class C {
    var Value int32 = 1
}
class Trigger {
    shared {
        var Count int32 = 0
        const Max int32 = 3
        prop Auto int32 { get; set }
        init { cleaner() }
        func M() int32 -> 1
    }
}
func Run() int32 {
    var x C? = C{}
    cleaner = func() { x = nil }
    if x == nil { return 0 }
    let n = Trigger.Count
    return x.Value
}
var cleaner () -> void = func() { }
Console.WriteLine(Run())`, "GS0158@20:14", "reject", "", "R15"}
            yield []object{"s02_5504_field_write_R11", `import System

class C {
    var Value int32 = 1
}
class Trigger {
    shared {
        var Count int32 = 0
        const Max int32 = 3
        prop Auto int32 { get; set }
        init { cleaner() }
        func M() int32 -> 1
    }
}
func Run() int32 {
    if g == nil { return 0 }
    Trigger.Count = 2
    return g.Value
}
var g C? = C{}
var cleaner () -> void = func() { g = nil }
Console.WriteLine(Run())`, "GS0158@18:14", "reject", "", "R11"}
            yield []object{"s02_5504_field_write_R15", `import System

class C {
    var Value int32 = 1
}
class Trigger {
    shared {
        var Count int32 = 0
        const Max int32 = 3
        prop Auto int32 { get; set }
        init { cleaner() }
        func M() int32 -> 1
    }
}
func Run() int32 {
    var x C? = C{}
    cleaner = func() { x = nil }
    if x == nil { return 0 }
    Trigger.Count = 2
    return x.Value
}
var cleaner () -> void = func() { }
Console.WriteLine(Run())`, "GS0158@20:14", "reject", "", "R15"}
            yield []object{"s03_5504_field_increment_R15", `import System

class C {
    var Value int32 = 1
}
class Trigger {
    shared {
        var Count int32 = 0
        const Max int32 = 3
        prop Auto int32 { get; set }
        init { cleaner() }
        func M() int32 -> 1
    }
}
func Run() int32 {
    var x C? = C{}
    cleaner = func() { x = nil }
    if x == nil { return 0 }
    Trigger.Count++
    return x.Value
}
var cleaner () -> void = func() { }
Console.WriteLine(Run())`, "GS0158@20:14", "reject", "", "R15"}
            yield []object{"s04_5504_auto_property_read_R11", `import System

class C {
    var Value int32 = 1
}
class Trigger {
    shared {
        var Count int32 = 0
        const Max int32 = 3
        prop Auto int32 { get; set }
        init { cleaner() }
        func M() int32 -> 1
    }
}
func Run() int32 {
    if g == nil { return 0 }
    let n = Trigger.Auto
    return g.Value
}
var g C? = C{}
var cleaner () -> void = func() { g = nil }
Console.WriteLine(Run())`, "GS0158@18:14", "reject", "", "R11"}
            yield []object{"s04_5504_auto_property_read_R15", `import System

class C {
    var Value int32 = 1
}
class Trigger {
    shared {
        var Count int32 = 0
        const Max int32 = 3
        prop Auto int32 { get; set }
        init { cleaner() }
        func M() int32 -> 1
    }
}
func Run() int32 {
    var x C? = C{}
    cleaner = func() { x = nil }
    if x == nil { return 0 }
    let n = Trigger.Auto
    return x.Value
}
var cleaner () -> void = func() { }
Console.WriteLine(Run())`, "GS0158@20:14", "reject", "", "R15"}
            yield []object{"s05_5504_auto_property_write_R15", `import System

class C {
    var Value int32 = 1
}
class Trigger {
    shared {
        var Count int32 = 0
        const Max int32 = 3
        prop Auto int32 { get; set }
        init { cleaner() }
        func M() int32 -> 1
    }
}
func Run() int32 {
    var x C? = C{}
    cleaner = func() { x = nil }
    if x == nil { return 0 }
    Trigger.Auto = 2
    return x.Value
}
var cleaner () -> void = func() { }
Console.WriteLine(Run())`, "GS0158@20:14", "reject", "", "R15"}
            yield []object{"s06_5504_static_method_call_R15", `import System

class C {
    var Value int32 = 1
}
class Trigger {
    shared {
        var Count int32 = 0
        const Max int32 = 3
        prop Auto int32 { get; set }
        init { cleaner() }
        func M() int32 -> 1
    }
}
func Run() int32 {
    var x C? = C{}
    cleaner = func() { x = nil }
    if x == nil { return 0 }
    let n = Trigger.M()
    return x.Value
}
var cleaner () -> void = func() { }
Console.WriteLine(Run())`, "GS0158@20:14", "reject", "", "R15"}
            yield []object{"s07_5504_const_read_R15", `import System

class C {
    var Value int32 = 1
}
class Trigger {
    shared {
        var Count int32 = 0
        const Max int32 = 3
        prop Auto int32 { get; set }
        init { cleaner() }
        func M() int32 -> 1
    }
}
func Run() int32 {
    var x C? = C{}
    cleaner = func() { x = nil }
    if x == nil { return 0 }
    let n = Trigger.Max
    return x.Value
}
var cleaner () -> void = func() { }
Console.WriteLine(Run())`, "", "run", "1", "R15"}
            yield []object{"s08_5504_derived_reads_base_field_R11", `import System

class C {
    var Value int32 = 1
}
open class Base {
    shared {
        var Count int32 = 0
        const Max int32 = 3
        prop Auto int32 { get; set }
        init { cleaner() }
        func M() int32 -> 1
    }
}
class Derived : Base { }
func Run() int32 {
    if g == nil { return 0 }
    let n = Derived.Count
    return g.Value
}
var g C? = C{}
var cleaner () -> void = func() { g = nil }
Console.WriteLine(Run())`, "GS0158@19:14", "reject", "", "R11"}
            yield []object{"s08_5504_derived_reads_base_field_R15", `import System

class C {
    var Value int32 = 1
}
open class Base {
    shared {
        var Count int32 = 0
        const Max int32 = 3
        prop Auto int32 { get; set }
        init { cleaner() }
        func M() int32 -> 1
    }
}
class Derived : Base { }
func Run() int32 {
    var x C? = C{}
    cleaner = func() { x = nil }
    if x == nil { return 0 }
    let n = Derived.Count
    return x.Value
}
var cleaner () -> void = func() { }
Console.WriteLine(Run())`, "GS0158@21:14", "reject", "", "R15"}
            yield []object{"s09_5504_derived_own_field_base_has_block_R11", `import System

class C {
    var Value int32 = 1
}
open class Base {
    shared {
        init { cleaner() }
    }
}
class Derived : Base {
    shared {
        var Own int32 = 0
    }
}
func Run() int32 {
    if g == nil { return 0 }
    let n = Derived.Own
    return g.Value
}
var g C? = C{}
var cleaner () -> void = func() { g = nil }
Console.WriteLine(Run())`, "", "run", "1", "R11"}
            yield []object{"s09_5504_derived_own_field_base_has_block_R15", `import System

class C {
    var Value int32 = 1
}
open class Base {
    shared {
        init { cleaner() }
    }
}
class Derived : Base {
    shared {
        var Own int32 = 0
    }
}
func Run() int32 {
    var x C? = C{}
    cleaner = func() { x = nil }
    if x == nil { return 0 }
    let n = Derived.Own
    return x.Value
}
var cleaner () -> void = func() { }
Console.WriteLine(Run())`, "", "run", "1", "R15"}
            yield []object{"s10_5504_generic_field_read_R15", `import System

class C {
    var Value int32 = 1
}
class Trigger[T] {
    shared {
        var Count int32 = 0
        const Max int32 = 3
        prop Auto int32 { get; set }
        init { cleaner() }
        func M() int32 -> 1
    }
}
func Run() int32 {
    var x C? = C{}
    cleaner = func() { x = nil }
    if x == nil { return 0 }
    let n = Trigger[int32].Count
    return x.Value
}
var cleaner () -> void = func() { }
Console.WriteLine(Run())`, "GS0158@20:14", "reject", "", "R15"}
            yield []object{"s11_5504_field_initializer_only_literal_R11", `import System

class C {
    var Value int32 = 1
}
class Trigger {
    shared {
        var Count int32 = 5
    }
}
func Run() int32 {
    if g == nil { return 0 }
    let n = Trigger.Count
    return g.Value
}
var g C? = C{}
var cleaner () -> void = func() { g = nil }
Console.WriteLine(Run())`, "", "run", "1", "R11"}
            yield []object{"s11_5504_field_initializer_only_literal_R15", `import System

class C {
    var Value int32 = 1
}
class Trigger {
    shared {
        var Count int32 = 5
    }
}
func Run() int32 {
    var x C? = C{}
    cleaner = func() { x = nil }
    if x == nil { return 0 }
    let n = Trigger.Count
    return x.Value
}
var cleaner () -> void = func() { }
Console.WriteLine(Run())`, "", "run", "1", "R15"}
            yield []object{"s12_5504_field_initializer_only_call_R11", `import System

class C {
    var Value int32 = 1
}
func Touch() int32 {
    cleaner()
    return 5
}
class Trigger {
    shared {
        var Count int32 = Touch()
    }
}
func Run() int32 {
    if g == nil { return 0 }
    let n = Trigger.Count
    return g.Value
}
var g C? = C{}
var cleaner () -> void = func() { g = nil }
Console.WriteLine(Run())`, "GS0158@18:14", "reject", "", "R11"}
            yield []object{"s12_5504_field_initializer_only_call_R15", `import System

class C {
    var Value int32 = 1
}
func Touch() int32 {
    cleaner()
    return 5
}
class Trigger {
    shared {
        var Count int32 = Touch()
    }
}
func Run() int32 {
    var x C? = C{}
    cleaner = func() { x = nil }
    if x == nil { return 0 }
    let n = Trigger.Count
    return x.Value
}
var cleaner () -> void = func() { }
Console.WriteLine(Run())`, "GS0158@20:14", "reject", "", "R15"}
            yield []object{"s13_5504_struct_field_read_R11", `import System

class C {
    var Value int32 = 1
}
struct Trigger {
    shared {
        var Count int32 = 0
        const Max int32 = 3
        prop Auto int32 { get; set }
        init { cleaner() }
        func M() int32 -> 1
    }
}
func Run() int32 {
    if g == nil { return 0 }
    let n = Trigger.Count
    return g.Value
}
var g C? = C{}
var cleaner () -> void = func() { g = nil }
Console.WriteLine(Run())`, "GS0158@18:14", "reject", "", "R11"}
            yield []object{"s13_5504_struct_field_read_R15", `import System

class C {
    var Value int32 = 1
}
struct Trigger {
    shared {
        var Count int32 = 0
        const Max int32 = 3
        prop Auto int32 { get; set }
        init { cleaner() }
        func M() int32 -> 1
    }
}
func Run() int32 {
    var x C? = C{}
    cleaner = func() { x = nil }
    if x == nil { return 0 }
    let n = Trigger.Count
    return x.Value
}
var cleaner () -> void = func() { }
Console.WriteLine(Run())`, "GS0158@20:14", "reject", "", "R15"}
            yield []object{"s14_5504_nested_inner_has_block_R11", `import System

class C {
    var Value int32 = 1
}
class Outer {
    class Inner {
    shared {
        var Count int32 = 0
        const Max int32 = 3
        prop Auto int32 { get; set }
        init { cleaner() }
        func M() int32 -> 1
    }
    }
}
func Run() int32 {
    if g == nil { return 0 }
    let n = Outer.Inner.Count
    return g.Value
}
var g C? = C{}
var cleaner () -> void = func() { g = nil }
Console.WriteLine(Run())`, "GS0158@20:14", "reject", "", "R11"}
            yield []object{"s14_5504_nested_inner_has_block_R15", `import System

class C {
    var Value int32 = 1
}
class Outer {
    class Inner {
    shared {
        var Count int32 = 0
        const Max int32 = 3
        prop Auto int32 { get; set }
        init { cleaner() }
        func M() int32 -> 1
    }
    }
}
func Run() int32 {
    var x C? = C{}
    cleaner = func() { x = nil }
    if x == nil { return 0 }
    let n = Outer.Inner.Count
    return x.Value
}
var cleaner () -> void = func() { }
Console.WriteLine(Run())`, "GS0158@22:14", "reject", "", "R15"}
            yield []object{"s15_5504_nested_outer_has_block_only_R15", `import System

class C {
    var Value int32 = 1
}
class Outer {
    shared {
        init { cleaner() }
    }
    class Inner {
        shared {
            var Count int32 = 0
        }
    }
}
func Run() int32 {
    var x C? = C{}
    cleaner = func() { x = nil }
    if x == nil { return 0 }
    let n = Outer.Inner.Count
    return x.Value
}
var cleaner () -> void = func() { }
Console.WriteLine(Run())`, "", "run", "1", "R15"}
            yield []object{"s16_5504_enum_member_R15", `import System

class C {
    var Value int32 = 1
}
enum Color { Red, Green }
class Trigger {
    shared {
        var Count int32 = 0
        const Max int32 = 3
        prop Auto int32 { get; set }
        init { cleaner() }
        func M() int32 -> 1
    }
}
func Run() int32 {
    var x C? = C{}
    cleaner = func() { x = nil }
    if x == nil { return 0 }
    let n = Color.Green
    return x.Value
}
var cleaner () -> void = func() { }
Console.WriteLine(Run())`, "", "run", "1", "R15"}
            yield []object{"s17_5504_no_block_anywhere_R15", `import System

class C {
    var Value int32 = 1
}
class Plain {
    shared {
        var Count int32 = 0
    }
}
func Run() int32 {
    var x C? = C{}
    cleaner = func() { x = nil }
    if x == nil { return 0 }
    let n = Plain.Count
    return x.Value
}
var cleaner () -> void = func() { }
Console.WriteLine(Run())`, "", "run", "1", "R15"}
            yield []object{"s18_5504_unrelated_type_with_block_R15", `import System

class C {
    var Value int32 = 1
}
class Trigger {
    shared {
        var Count int32 = 0
        const Max int32 = 3
        prop Auto int32 { get; set }
        init { cleaner() }
        func M() int32 -> 1
    }
}
func Run() int32 {
    var x C? = C{}
    cleaner = func() { x = nil }
    if x == nil { return 0 }
    let n = 1
    return x.Value
}
var cleaner () -> void = func() { }
Console.WriteLine(Run())`, "", "run", "1", "R15"}
            yield []object{"s19_5504_field_read_inside_condition_R15", `import System

class C {
    var Value int32 = 1
}
class Trigger {
    shared {
        var Count int32 = 0
        const Max int32 = 3
        prop Auto int32 { get; set }
        init { cleaner() }
        func M() int32 -> 1
    }
}
func Run() int32 {
    var x C? = C{}
    cleaner = func() { x = nil }
    if x == nil { return 0 }
    if Trigger.Count == 7 { /* Only the condition affects the tested path. */ }
    return x.Value
}
var cleaner () -> void = func() { }
Console.WriteLine(Run())`, "GS0158@20:14", "reject", "", "R15"}
            yield []object{"s20_5504_field_read_in_loop_R15", `import System

class C {
    var Value int32 = 1
}
class Trigger {
    shared {
        var Count int32 = 0
        const Max int32 = 3
        prop Auto int32 { get; set }
        init { cleaner() }
        func M() int32 -> 1
    }
}
func Run() int32 {
    var x C? = C{}
    cleaner = func() { x = nil }
    if x == nil { return 0 }
    for var i = 0; i < 2; i++ {
        let n = Trigger.Count
    }
    return x.Value
}
var cleaner () -> void = func() { }
Console.WriteLine(Run())`, "GS0158@22:14", "reject", "", "R15"}
            yield []object{"s21_5504_static_event_subscription_R11", `import System

class C {
    var Value int32 = 1
}
class Trigger {
    shared {
        event Changed () -> void
        init { cleaner() }
    }
}
func Run() int32 {
    if g == nil { return 0 }
    Trigger.Changed += func() { }
    return g.Value
}
var g C? = C{}
var cleaner () -> void = func() { g = nil }
Console.WriteLine(Run())`, "GS0158@15:14", "reject", "", "R11"}
            yield []object{"s21_5504_static_event_subscription_R15", `import System

class C {
    var Value int32 = 1
}
class Trigger {
    shared {
        event Changed () -> void
        init { cleaner() }
    }
}
func Run() int32 {
    var x C? = C{}
    cleaner = func() { x = nil }
    if x == nil { return 0 }
    Trigger.Changed += func() { }
    return x.Value
}
var cleaner () -> void = func() { }
Console.WriteLine(Run())`, "GS0158@17:14", "reject", "", "R15"}
            yield []object{"s22_5504_derived_reads_base_property_R11", `import System

class C {
    var Value int32 = 1
}
open class Base {
    shared {
        var Count int32 = 0
        const Max int32 = 3
        prop Auto int32 { get; set }
        init { cleaner() }
        func M() int32 -> 1
    }
}
class Derived : Base { }
func Run() int32 {
    if g == nil { return 0 }
    let n = Derived.Auto
    return g.Value
}
var g C? = C{}
var cleaner () -> void = func() { g = nil }
Console.WriteLine(Run())`, "GS0158@19:14", "reject", "", "R11"}
            yield []object{"s22_5504_derived_reads_base_property_R15", `import System

class C {
    var Value int32 = 1
}
open class Base {
    shared {
        var Count int32 = 0
        const Max int32 = 3
        prop Auto int32 { get; set }
        init { cleaner() }
        func M() int32 -> 1
    }
}
class Derived : Base { }
func Run() int32 {
    var x C? = C{}
    cleaner = func() { x = nil }
    if x == nil { return 0 }
    let n = Derived.Auto
    return x.Value
}
var cleaner () -> void = func() { }
Console.WriteLine(Run())`, "GS0158@21:14", "reject", "", "R15"}
            yield []object{"s23_5504_derived_writes_base_field_R15", `import System

class C {
    var Value int32 = 1
}
open class Base {
    shared {
        var Count int32 = 0
        const Max int32 = 3
        prop Auto int32 { get; set }
        init { cleaner() }
        func M() int32 -> 1
    }
}
class Derived : Base { }
func Run() int32 {
    var x C? = C{}
    cleaner = func() { x = nil }
    if x == nil { return 0 }
    Derived.Count = 3
    return x.Value
}
var cleaner () -> void = func() { }
Console.WriteLine(Run())`, "GS0158@21:14", "reject", "", "R15"}
            yield []object{"s24_5504_derived_subscribes_base_event_R11", `import System

class C {
    var Value int32 = 1
}
open class Base {
    shared {
        event Changed () -> void
        init { cleaner() }
    }
}
class Derived : Base { }
func Run() int32 {
    if g == nil { return 0 }
    Derived.Changed += func() { }
    return g.Value
}
var g C? = C{}
var cleaner () -> void = func() { g = nil }
Console.WriteLine(Run())`, "GS0158@16:14", "reject", "", "R11"}
            yield []object{"s24_5504_derived_subscribes_base_event_R15", `import System

class C {
    var Value int32 = 1
}
open class Base {
    shared {
        event Changed () -> void
        init { cleaner() }
    }
}
class Derived : Base { }
func Run() int32 {
    var x C? = C{}
    cleaner = func() { x = nil }
    if x == nil { return 0 }
    Derived.Changed += func() { }
    return x.Value
}
var cleaner () -> void = func() { }
Console.WriteLine(Run())`, "GS0158@18:14", "reject", "", "R15"}
            yield []object{"s25_5504_derived_hides_base_field_R11", `import System

class C {
    var Value int32 = 1
}
open class Base {
    shared {
        var Count int32 = 0
        init { cleaner() }
    }
}
class Derived : Base {
    shared {
        var Count int32 = 1
    }
}
func Run() int32 {
    if g == nil { return 0 }
    let n = Derived.Count
    return g.Value
}
var g C? = C{}
var cleaner () -> void = func() { g = nil }
Console.WriteLine(Run())`, "", "run", "1", "R11"}
            yield []object{"s25_5504_derived_hides_base_field_R15", `import System

class C {
    var Value int32 = 1
}
open class Base {
    shared {
        var Count int32 = 0
        init { cleaner() }
    }
}
class Derived : Base {
    shared {
        var Count int32 = 1
    }
}
func Run() int32 {
    var x C? = C{}
    cleaner = func() { x = nil }
    if x == nil { return 0 }
    let n = Derived.Count
    return x.Value
}
var cleaner () -> void = func() { }
Console.WriteLine(Run())`, "", "run", "1", "R15"}
            yield []object{"s26_5504_generic_derived_reads_generic_base_field_R11", `import System

class C {
    var Value int32 = 1
}
open class Base[T] {
    shared {
        var Count int32 = 0
        const Max int32 = 3
        prop Auto int32 { get; set }
        init { cleaner() }
        func M() int32 -> 1
    }
}
class Derived : Base[int32] { }
func Run() int32 {
    if g == nil { return 0 }
    let n = Derived.Count
    return g.Value
}
var g C? = C{}
var cleaner () -> void = func() { g = nil }
Console.WriteLine(Run())`, "GS0158@19:14", "reject", "", "R11"}
            yield []object{"s26_5504_generic_derived_reads_generic_base_field_R15", `import System

class C {
    var Value int32 = 1
}
open class Base[T] {
    shared {
        var Count int32 = 0
        const Max int32 = 3
        prop Auto int32 { get; set }
        init { cleaner() }
        func M() int32 -> 1
    }
}
class Derived : Base[int32] { }
func Run() int32 {
    var x C? = C{}
    cleaner = func() { x = nil }
    if x == nil { return 0 }
    let n = Derived.Count
    return x.Value
}
var cleaner () -> void = func() { }
Console.WriteLine(Run())`, "GS0158@21:14", "reject", "", "R15"}
            yield []object{"s27_5504_field_initializer_only_call_constructed_R11", `import System

class C {
    var Value int32 = 1
}
func Touch() int32 {
    cleaner()
    return 5
}
class Trigger {
    shared {
        var Count int32 = Touch()
    }
}
func Run() int32 {
    if g == nil { return 0 }
    let t = Trigger{}
    return g.Value
}
var g C? = C{}
var cleaner () -> void = func() { g = nil }
Console.WriteLine(Run())`, "", "run", "1", "R11"}
            yield []object{"s27_5504_field_initializer_only_call_constructed_R15", `import System

class C {
    var Value int32 = 1
}
func Touch() int32 {
    cleaner()
    return 5
}
class Trigger {
    shared {
        var Count int32 = Touch()
    }
}
func Run() int32 {
    var x C? = C{}
    cleaner = func() { x = nil }
    if x == nil { return 0 }
    let t = Trigger{}
    return x.Value
}
var cleaner () -> void = func() { }
Console.WriteLine(Run())`, "", "run", "1", "R15"}
            yield []object{"v01_5520_static_field_read_member_path", `import System

class C {
    var Value int32 = 1
}
class Animal { var Name string = "a" }
class Box {
    let Pet Animal?
    init(p Animal?) { Pet = p }
}
func Touch() int32 { return 5 }
class Trigger {
    shared {
        var Count int32 = Touch()
    }
}
func Run(b Box) string {
    if b.Pet == nil { return "" }
    let n = Trigger.Count
    return b.Pet.Name
}
Console.WriteLine(Run(Box(Animal())))`, "GS0158@20:18", "reject", "", "R15"}
            yield []object{"v02_5520_static_field_read_by_reference_parameter", `import System

class C {
    var Value int32 = 1
}
class Animal { var Name string = "a" }
class Box {
    let Pet Animal?
    init(p Animal?) { Pet = p }
}
func Touch() int32 { return 5 }
class Trigger {
    shared {
        var Count int32 = Touch()
    }
}
func Run(ref a C?) int32 {
    if a == nil { return 0 }
    let n = Trigger.Count
    return a.Value
}
var xs = []C?{C{}}
Console.WriteLine(Run(ref xs[0]))`, "GS0158@20:14", "reject", "", "R12"}
            yield []object{"v03_5520_literal_only_type_keeps_member_path", `import System

class C {
    var Value int32 = 1
}
class Animal { var Name string = "a" }
class Box {
    let Pet Animal?
    init(p Animal?) { Pet = p }
}
func Touch() int32 { return 5 }
class Trigger {
    shared {
        var Count int32 = 5
        var Neg int32 = -1
        var Wrapped int32 = (2)
        var Name string = "x"
        var Nothing C? = nil
    }
}
func Run(b Box) string {
    if b.Pet == nil { return "" }
    let n = Trigger.Count + Trigger.Neg + Trigger.Wrapped + Trigger.Name.Length
    return b.Pet.Name
}
Console.WriteLine(Run(Box(Animal())))`, "", "run", "a", "R15"}
            yield []object{"v04_5520_literal_only_type_keeps_by_reference_parameter", `import System

class C {
    var Value int32 = 1
}
class Animal { var Name string = "a" }
class Box {
    let Pet Animal?
    init(p Animal?) { Pet = p }
}
func Touch() int32 { return 5 }
class Trigger {
    shared {
        var Count int32 = 5
    }
}
func Run(ref a C?) int32 {
    if a == nil { return 0 }
    let n = Trigger.Count
    return a.Value
}
var xs = []C?{C{}}
Console.WriteLine(Run(ref xs[0]))`, "", "run", "1", "R12"}
            yield []object{"v05_5520_const_read_keeps_member_path", `import System

class C {
    var Value int32 = 1
}
class Animal { var Name string = "a" }
class Box {
    let Pet Animal?
    init(p Animal?) { Pet = p }
}
func Touch() int32 { return 5 }
class Trigger {
    shared {
        const K int32 = 3
        var Count int32 = Touch()
    }
}
func Run(b Box) string {
    if b.Pet == nil { return "" }
    let n = Trigger.K
    return b.Pet.Name
}
Console.WriteLine(Run(Box(Animal())))`, "", "run", "a", "R15"}
            yield []object{"v06_5520_construction_keeps_member_path", `import System

class C {
    var Value int32 = 1
}
class Animal { var Name string = "a" }
class Box {
    let Pet Animal?
    init(p Animal?) { Pet = p }
}
func Touch() int32 { return 5 }
class Trigger {
    var Id int32
    shared {
        var Count int32 = Touch()
    }
}
func Run(b Box) string {
    if b.Pet == nil { return "" }
    let t = Trigger{}
    return b.Pet.Name
}
Console.WriteLine(Run(Box(Animal())))`, "", "run", "a", "R15"}
            yield []object{"v07_5520_instance_member_read_keeps_member_path", `import System

class C {
    var Value int32 = 1
}
class Animal { var Name string = "a" }
class Box {
    let Pet Animal?
    init(p Animal?) { Pet = p }
}
func Touch() int32 { return 5 }
class Trigger {
    var Id int32
    shared {
        var Count int32 = Touch()
    }
}
func Run(b Box, t Trigger) string {
    if b.Pet == nil { return "" }
    let n = t.Id
    return b.Pet.Name
}
Console.WriteLine(Run(Box(Animal()), Trigger{}))`, "", "run", "a", "R15"}
            yield []object{"v08_5520_static_property_read", `import System

class C {
    var Value int32 = 1
}
class Animal { var Name string = "a" }
class Box {
    let Pet Animal?
    init(p Animal?) { Pet = p }
}
func Touch() int32 { return 5 }
class Trigger {
    shared {
        var Seed int32 = Touch()
        prop Auto int32 { get; set }
    }
}
func Run(b Box) string {
    if b.Pet == nil { return "" }
    let n = Trigger.Auto
    return b.Pet.Name
}
Console.WriteLine(Run(Box(Animal())))`, "GS0158@21:18", "reject", "", "R15"}
            yield []object{"v09_5520_static_field_write", `import System

class C {
    var Value int32 = 1
}
func Touch() int32 {
    cleaner()
    return 5
}
class Trigger {
    shared {
        var Count int32 = Touch()
    }
}
func Run() int32 {
    var x C? = C{}
    cleaner = func() { x = nil }
    if x == nil { return 0 }
    Trigger.Count = 7
    return x.Value
}
var cleaner () -> void = func() { }
Console.WriteLine(Run())`, "GS0158@20:14", "reject", "", "R15"}
            yield []object{"v10_5520_static_event_subscription", `import System

class C {
    var Value int32 = 1
}
class Animal { var Name string = "a" }
class Box {
    let Pet Animal?
    init(p Animal?) { Pet = p }
}
func Touch() int32 { return 5 }
class Trigger {
    shared {
        var Seed int32 = Touch()
        event Changed () -> void
    }
}
func Run(b Box) string {
    if b.Pet == nil { return "" }
    Trigger.Changed += func() { }
    return b.Pet.Name
}
Console.WriteLine(Run(Box(Animal())))`, "GS0158@21:18", "reject", "", "R15"}
            yield []object{"v11_5520_literal_field_of_a_type_with_a_call_initializer", `import System

class C {
    var Value int32 = 1
}
class Animal { var Name string = "a" }
class Box {
    let Pet Animal?
    init(p Animal?) { Pet = p }
}
func Touch() int32 { return 5 }
class Trigger {
    shared {
        var A int32 = 1
        var B int32 = Touch()
    }
}
func Run(b Box) string {
    if b.Pet == nil { return "" }
    let n = Trigger.A
    return b.Pet.Name
}
Console.WriteLine(Run(Box(Animal())))`, "GS0158@21:18", "reject", "", "R15"}
            yield []object{"v12_5520_struct_static_field_read", `import System

class C {
    var Value int32 = 1
}
class Animal { var Name string = "a" }
class Box {
    let Pet Animal?
    init(p Animal?) { Pet = p }
}
func Touch() int32 { return 5 }
struct Trigger {
    shared {
        var Count int32 = Touch()
    }
}
func Run(b Box) string {
    if b.Pet == nil { return "" }
    let n = Trigger.Count
    return b.Pet.Name
}
Console.WriteLine(Run(Box(Animal())))`, "GS0158@20:18", "reject", "", "R15"}
            yield []object{"v13_5520_generic_static_field_read", `import System

class C {
    var Value int32 = 1
}
class Animal { var Name string = "a" }
class Box {
    let Pet Animal?
    init(p Animal?) { Pet = p }
}
func Touch() int32 { return 5 }
class Trigger[T] {
    shared {
        var Count int32 = Touch()
    }
}
func Run(b Box) string {
    if b.Pet == nil { return "" }
    let n = Trigger[int32].Count
    return b.Pet.Name
}
Console.WriteLine(Run(Box(Animal())))`, "GS0158@20:18", "reject", "", "R15"}
            yield []object{"v14_5520_derived_reads_base_field", `import System

class C {
    var Value int32 = 1
}
class Animal { var Name string = "a" }
class Box {
    let Pet Animal?
    init(p Animal?) { Pet = p }
}
func Touch() int32 { return 5 }
open class Base {
    shared {
        var Count int32 = Touch()
    }
}
class Derived : Base { }
func Run(b Box) string {
    if b.Pet == nil { return "" }
    let n = Derived.Count
    return b.Pet.Name
}
Console.WriteLine(Run(Box(Animal())))`, "GS0158@21:18", "reject", "", "R15"}
            yield []object{"v15_5520_derived_initializer_does_not_count_for_a_base_member", `import System

class C {
    var Value int32 = 1
}
class Animal { var Name string = "a" }
class Box {
    let Pet Animal?
    init(p Animal?) { Pet = p }
}
func Touch() int32 { return 5 }
open class Base {
    shared {
        var Count int32 = 1
    }
}
class Derived : Base {
    shared {
        var Own int32 = Touch()
    }
}
func Run(b Box) string {
    if b.Pet == nil { return "" }
    let n = Derived.Count
    return b.Pet.Name
}
Console.WriteLine(Run(Box(Animal())))`, "", "run", "a", "R15"}
            yield []object{"v16_5520_static_method_reads_own_field", `import System

class C {
    var Value int32 = 1
}
class Animal { var Name string = "a" }
class Box {
    let Pet Animal?
    init(p Animal?) { Pet = p }
}
func Touch() int32 { return 5 }
class Trigger {
    shared {
        var Count int32 = Touch()
        func Peek(b Box) string {
            if b.Pet == nil { return "" }
            let n = Trigger.Count
            return b.Pet.Name
        }
    }
}
func Run(b Box) string -> Trigger.Peek(b)
Console.WriteLine(Run(Box(Animal())))`, "GS0158@18:26", "reject", "", "R15"}
            yield []object{"v17_5520_instance_method_reads_static_field", `import System

class C {
    var Value int32 = 1
}
class Animal { var Name string = "a" }
class Box {
    let Pet Animal?
    init(p Animal?) { Pet = p }
}
func Touch() int32 { return 5 }
class Trigger {
    var Id int32
    func Peek(b Box) string {
        if b.Pet == nil { return "" }
        let n = Trigger.Count
        return b.Pet.Name
    }
    shared {
        var Count int32 = Touch()
    }
}
func Run(b Box) string -> Trigger{}.Peek(b)
Console.WriteLine(Run(Box(Animal())))`, "GS0158@17:22", "reject", "", "R15"}
            yield []object{"v18_5520_static_field_read_in_a_loop", `import System

class C {
    var Value int32 = 1
}
class Animal { var Name string = "a" }
class Box {
    let Pet Animal?
    init(p Animal?) { Pet = p }
}
func Touch() int32 { return 5 }
class Trigger {
    shared {
        var Count int32 = Touch()
    }
}
func Run(b Box) string {
    if b.Pet == nil { return "" }
    for var i = 0; i < 2; i++ {
        let n = Trigger.Count
    }
    return b.Pet.Name
}
Console.WriteLine(Run(Box(Animal())))`, "GS0158@22:18", "reject", "", "R15"}
            yield []object{"v19_5520_type_without_initializers_keeps_member_path", `import System

class C {
    var Value int32 = 1
}
class Animal { var Name string = "a" }
class Box {
    let Pet Animal?
    init(p Animal?) { Pet = p }
}
func Touch() int32 { return 5 }
class Trigger {
    shared {
        var Count int32
    }
}
func Run(b Box) string {
    if b.Pet == nil { return "" }
    let n = Trigger.Count
    return b.Pet.Name
}
Console.WriteLine(Run(Box(Animal())))`, "", "run", "a", "R15"}
            yield []object{"v20_5520_plain_local_keeps_the_fact_across_a_static_read", `import System

class C {
    var Value int32 = 1
}
func Touch() int32 { return 5 }
class Trigger {
    shared {
        var Count int32 = Touch()
    }
}
func Run(s string?) int32 {
    if s == nil { return 0 }
    let n = Trigger.Count
    return s.Length
}
Console.WriteLine(Run("ab"))`, "", "run", "2", "R12"}
            yield []object{"v21_5520_static_read_in_a_function_literal_that_is_not_run_keeps_the_fact", `import System

class C {
    var Value int32 = 1
}
func Touch() int32 { return 5 }
class Trigger {
    shared {
        var Count int32 = Touch()
    }
}
func Run(ref a C?) int32 {
    if a == nil { return 0 }
    let f = func() int32 { return Trigger.Count }
    return a.Value
}
var xs = []C?{C{}}
Console.WriteLine(Run(ref xs[0]))`, "", "run", "1", "R12"}
            yield []object{"v22_5520_literal_initializer_through_a_user_defined_conversion", `import System

class C {
    var Value int32 = 1
}
struct Token {
    var Raw int32
}
func operator implicit(value int32) Token {
    cleaner()
    return Token{Raw: value}
}
class Trigger {
    shared {
        var Seed Token = 1
    }
}
func Run() int32 {
    var x C? = C{}
    cleaner = func() { x = nil }
    if x == nil { return 0 }
    let n = Trigger.Seed
    return x.Value
}
var cleaner () -> void = func() { }
Console.WriteLine(Run())`, "GS0158@23:14", "reject", "", "R15"}
            yield []object{"v23_5520_nil_initializer_through_a_user_defined_conversion", `import System

class C {
    var Value int32 = 1
}
struct Token {
    var Raw int32
}
func operator implicit(value string?) Token {
    cleaner()
    return Token{Raw: 1}
}
class Trigger {
    shared {
        var Seed Token = nil
    }
}
func Run() int32 {
    var x C? = C{}
    cleaner = func() { x = nil }
    if x == nil { return 0 }
    let n = Trigger.Seed
    return x.Value
}
var cleaner () -> void = func() { }
Console.WriteLine(Run())`, "GS0158@23:14", "reject", "", "R15"}
            yield []object{"v24_5520_nil_initializer_of_an_optional_value_type_keeps_the_fact", `import System

class C {
    var Value int32 = 1
}
struct Token {
    var Raw int32
}
func operator implicit(value string?) Token {
    cleaner()
    return Token{Raw: 1}
}
class Trigger {
    shared {
        var Spare Token? = nil
    }
}
func Run() int32 {
    var x C? = C{}
    cleaner = func() { x = nil }
    if x == nil { return 0 }
    let n = Trigger.Spare
    return x.Value
}
var cleaner () -> void = func() { }
Console.WriteLine(Run())`, "", "run", "1", "R15"}
            yield []object{"v25_5520_literal_under_an_extension_unary_operator", `import System

class C {
    var Value int32 = 1
}
func (s string) operator -() int32 {
    cleaner()
    return 5
}
class Trigger {
    shared {
        var Seed int32 = -"x"
    }
}
func Run() int32 {
    var x C? = C{}
    cleaner = func() { x = nil }
    if x == nil { return 0 }
    let n = Trigger.Seed
    return x.Value
}
var cleaner () -> void = func() { }
Console.WriteLine(Run())`, "GS0158@20:14", "reject", "", "R15"}
            yield []object{"v26_5520_int32_min_value_literal_keeps_the_fact", `import System

class C {
    var Value int32 = 1
}
class Trigger {
    shared {
        var Seed int32 = -2147483648
    }
}
func Run() int32 {
    var x C? = C{}
    cleaner = func() { x = nil }
    if x == nil { return 0 }
    let n = Trigger.Seed
    return x.Value
}
var cleaner () -> void = func() { }
Console.WriteLine(Run())`, "", "run", "1", "R15"}
            yield []object{"v27_5520_negated_char_literal_keeps_the_fact", `import System

class C {
    var Value int32 = 1
}
class Trigger {
    shared {
        var Seed int32 = -'a'
    }
}
func Run() int32 {
    var x C? = C{}
    cleaner = func() { x = nil }
    if x == nil { return 0 }
    let n = Trigger.Seed
    return x.Value
}
var cleaner () -> void = func() { }
Console.WriteLine(Run())`, "", "run", "1", "R15"}
            yield []object{"r1_5482_ref_alias_of_closure_replaced_callable", `import System

class C {
    var Value int32 = 1
}
class Holder {
    var Callback () -> void
}
func Wrapper(h Holder) {
    h.Callback()
}
func Check(h Holder) bool {
    h.Callback()
    return true
}
func Run(callback () -> void) int32 {
    var x C? = C{}
    var action = callback
    let ref alias = action
    let h = Holder{}
    h.Callback = func() { action = func() { x = nil } }
    alias = callback
    Wrapper(h)
    if x == nil { return 0 }
    alias()
    return x.Value
}
func Main() { Console.WriteLine(Run(func() { })) }`, "GS0158@26:14", "reject", "", "R15"}
            yield []object{"r2_5482_condition_call_replaces_the_aliased_callable", `import System

class C {
    var Value int32 = 1
}
class Holder {
    var Callback () -> void
}
func Wrapper(h Holder) {
    h.Callback()
}
func Check(h Holder) bool {
    h.Callback()
    return true
}
func Run(callback () -> void) int32 {
    var x C? = C{}
    var action = callback
    let ref alias = action
    let h = Holder{}
    h.Callback = func() { action = func() { x = nil } }
    alias = callback
    if Check(h) { /* Only the condition affects the tested path. */
    }
    if x == nil { return 0 }
    alias()
    return x.Value
}
func Main() { Console.WriteLine(Run(func() { })) }`, "GS0158@27:14", "reject", "", "R15"}
            yield []object{"r7_5482_condition_call_replaces_the_aliased_callable_inside_the_body", `import System

class C {
    var Value int32 = 1
}
class Holder {
    var Callback () -> void
}
func Wrapper(h Holder) {
    h.Callback()
}
func Check(h Holder) bool {
    h.Callback()
    return true
}
func Run(callback () -> void) int32 {
    var x C? = C{}
    var action = callback
    let ref alias = action
    let h = Holder{}
    h.Callback = func() { action = func() { x = nil } }
    alias = callback
    if Check(h) {
        if x == nil { return 0 }
        alias()
        return x.Value
    }
    return 2
}
func Main() { Console.WriteLine(Run(func() { })) }`, "GS0158@26:18", "reject", "", "R15"}
            yield []object{"r3_5482_two_level_ref_alias_chain", `import System

class C {
    var Value int32 = 1
}
class Holder {
    var Callback () -> void
}
func Wrapper(h Holder) {
    h.Callback()
}
func Check(h Holder) bool {
    h.Callback()
    return true
}
func Run(callback () -> void) int32 {
    var x C? = C{}
    var action = callback
    let ref first = action
    let ref second = first
    let h = Holder{}
    h.Callback = func() { action = func() { x = nil } }
    second = callback
    Wrapper(h)
    if x == nil { return 0 }
    second()
    return x.Value
}
func Main() { Console.WriteLine(Run(func() { })) }`, "GS0158@27:14", "reject", "", "R15"}
            yield []object{"r4_5482_ref_alias_without_a_call_keeps_the_fact", `import System

class C {
    var Value int32 = 1
}
class Holder {
    var Callback () -> void
}
func Wrapper(h Holder) {
    h.Callback()
}
func Check(h Holder) bool {
    h.Callback()
    return true
}
func Run(callback () -> void) int32 {
    var x C? = C{}
    var action = callback
    let ref alias = action
    let clear = func() { x = nil }
    alias = callback
    if x == nil { return 0 }
    alias()
    return x.Value
}
func Main() { Console.WriteLine(Run(func() { })) }`, "", "run", "1", "R15"}
            yield []object{"r6_5482_plain_alias_keeps_the_fact_across_a_call", `import System

class C {
    var Value int32 = 1
}
class Holder {
    var Callback () -> void
}
func Wrapper(h Holder) {
    h.Callback()
}
func Check(h Holder) bool {
    h.Callback()
    return true
}
func Touch() {
}
func Run(callback () -> void) int32 {
    var x C? = C{}
    var alias = callback
    let clear = func() { x = nil }
    Touch()
    if x == nil { return 0 }
    alias()
    return x.Value
}
func Main() { Console.WriteLine(Run(func() { })) }`, "", "run", "1", "R15"}
            yield []object{"r5_5482_filter_runs_a_closure_that_replaces_the_aliased_callable", `import System

class C {
    var Value int32 = 1
}
class Holder {
    var Callback () -> void
}
func Wrapper(h Holder) {
    h.Callback()
}
func Check(h Holder) bool {
    h.Callback()
    return true
}
func Run(callback () -> void) int32 {
    var x C? = C{}
    var action = callback
    let ref alias = action
    let clear = func() { x = nil }
    let h = Holder{}
    h.Callback = func() { action = clear }
    alias = callback
    if x == nil { return 0 }
    try {
        try {
            try {
                throw FormatException("f")
            } finally {
                throw InvalidOperationException("g")
            }
        } catch (InvalidOperationException) {
            alias()
            return x.Value
        }
    } catch (FormatException) when Check(h) {
        return 0
    }
    return 2
}
func Main() { Console.WriteLine(Run(func() { })) }`, "GS0158@34:22", "reject", "", "R15"}
            yield []object{"t01_5231_lazy_value_kills_a_by_reference_parameter_R16", `import System
import System.Collections.Generic
import System.Text

class C {
    var Value int32 = 1
}
class Animal { var Name string = "a" }
class Box {
    let Pet Animal?
    init(p Animal?) { Pet = p }
}

func Run(ref a C?, xs []C?) int32 {
    let lazy = Lazy[int32](() -> {
        xs[0] = nil
        return 1
    })
    if a == nil { return 0 }
    let n = lazy.Value
    return a.Value + n
}
var xs = []C?{C{}}
Console.WriteLine(Run(ref xs[0], xs))`, "GS0158@21:14", "reject", "", "R16"}
            yield []object{"t02_5231_lazy_value_kills_a_member_path_R16", `import System
import System.Collections.Generic
import System.Text

class C {
    var Value int32 = 1
}
class Animal { var Name string = "a" }
class Box {
    let Pet Animal?
    init(p Animal?) { Pet = p }
}

func Run(b Box) string {
    let lazy = Lazy[int32](() -> 1)
    if b.Pet == nil { return "" }
    let n = lazy.Value
    return b.Pet.Name
}
Console.WriteLine(Run(Box(Animal())))`, "GS0158@18:18", "reject", "", "R16"}
            yield []object{"t03_5231_string_length_keeps_a_member_path_R16", `import System
import System.Collections.Generic
import System.Text

class C {
    var Value int32 = 1
}
class Animal { var Name string = "a" }
class Box {
    let Pet Animal?
    init(p Animal?) { Pet = p }
}

func Run(b Box, s string) string {
    if b.Pet == nil { return "" }
    let n = s.Length
    return b.Pet.Name + n.ToString()
}
Console.WriteLine(Run(Box(Animal()), "abc"))`, "", "run", "a3", "R16"}
            yield []object{"t04_5231_list_count_keeps_a_by_reference_parameter_R16", `import System
import System.Collections.Generic
import System.Text

class C {
    var Value int32 = 1
}
class Animal { var Name string = "a" }
class Box {
    let Pet Animal?
    init(p Animal?) { Pet = p }
}

func Run(ref a C?, xs []C?, list List[int32]) int32 {
    if a == nil { return 0 }
    let n = list.Count
    return a.Value + n
}
var xs = []C?{C{}}
Console.WriteLine(Run(ref xs[0], xs, List[int32]{1, 2}))`, "", "run", "3", "R16"}
            yield []object{"t05_5231_string_builder_length_keeps_a_closure_assigned_local_R16", `import System
import System.Collections.Generic
import System.Text

class C {
    var Value int32 = 1
}
class Animal { var Name string = "a" }
class Box {
    let Pet Animal?
    init(p Animal?) { Pet = p }
}

func Run(sb StringBuilder) int32 {
    var x C? = C{}
    let clear = func() { x = nil }
    if x == nil { return 0 }
    let n = sb.Length
    return x.Value + n
}
Console.WriteLine(Run(StringBuilder("ab")))`, "", "run", "3", "R16"}
            yield []object{"t06_5231_lazy_value_runs_an_escaped_closure_R16", `import System
import System.Collections.Generic
import System.Text

class C {
    var Value int32 = 1
}
class Animal { var Name string = "a" }
class Box {
    let Pet Animal?
    init(p Animal?) { Pet = p }
}

func Run() int32 {
    var x C? = C{}
    let lazy = Lazy[int32](() -> {
        x = nil
        return 1
    })
    if x == nil { return 0 }
    let n = lazy.Value
    return x.Value + n
}
Console.WriteLine(Run())`, "GS0158@22:14", "reject", "", "R16"}
            yield []object{"t07_5231_lazy_value_in_a_condition_R16", `import System
import System.Collections.Generic
import System.Text

class C {
    var Value int32 = 1
}
class Animal { var Name string = "a" }
class Box {
    let Pet Animal?
    init(p Animal?) { Pet = p }
}

func Run() int32 {
    var x C? = C{}
    let lazy = Lazy[int32](() -> {
        x = nil
        return 1
    })
    if x == nil { return 0 }
    if lazy.Value > 0 { /* Only the condition affects the tested path. */
    }
    return x.Value
}
Console.WriteLine(Run())`, "GS0158@23:14", "reject", "", "R16"}
            yield []object{"t08_5231_lazy_value_in_a_loop_R16", `import System
import System.Collections.Generic
import System.Text

class C {
    var Value int32 = 1
}
class Animal { var Name string = "a" }
class Box {
    let Pet Animal?
    init(p Animal?) { Pet = p }
}

func Run(n int32) int32 {
    var x C? = C{}
    let lazy = Lazy[int32](() -> {
        x = nil
        return 1
    })
    if x == nil { return 0 }
    var total int32 = 0
    for var i = 0; i < n; i++ {
        total = total + x.Value + lazy.Value
    }
    return total
}
Console.WriteLine(Run(2))`, "GS0158@23:27", "reject", "", "R16"}
            yield []object{"t09_5231_string_length_in_a_loop_R16_loop_is_stricter", `import System
import System.Collections.Generic
import System.Text

class C {
    var Value int32 = 1
}
class Animal { var Name string = "a" }
class Box {
    let Pet Animal?
    init(p Animal?) { Pet = p }
}

func Run(s string) int32 {
    var x C? = C{}
    let clear = func() { x = nil }
    if x == nil { return 0 }
    var total int32 = 0
    for var i = 0; i < 2; i++ {
        total = total + x.Value + s.Length
    }
    return total
}
Console.WriteLine(Run("abc"))`, "", "run", "8", "ADR-0213 W5 (#5549)"}
            yield []object{"t10_5231_interface_count_kills_R16", `import System
import System.Collections.Generic
import System.Text

class C {
    var Value int32 = 1
}
class Animal { var Name string = "a" }
class Box {
    let Pet Animal?
    init(p Animal?) { Pet = p }
}

func Run(b Box, c ICollection[int32]) string {
    if b.Pet == nil { return "" }
    let n = c.Count
    return b.Pet.Name + n.ToString()
}
Console.WriteLine(Run(Box(Animal()), List[int32]{1}))`, "GS0158@17:18", "reject", "", "R16"}
            yield []object{"t11_5231_static_getter_kills_R16", `import System
import System.Collections.Generic
import System.Text

class C {
    var Value int32 = 1
}
class Animal { var Name string = "a" }
class Box {
    let Pet Animal?
    init(p Animal?) { Pet = p }
}

func Run(b Box) string {
    if b.Pet == nil { return "" }
    let n = Environment.NewLine
    return b.Pet.Name + n.ToString()
}
Console.WriteLine(Run(Box(Animal())))`, "GS0158@17:18", "reject", "", "R16"}
            yield []object{"t12_5231_lazy_value_in_a_property_pattern_R16", `import System

class C {
    var Value int32 = 1
}
func Run(ref a C?, xs []C?) int32 {
    let lazy = Lazy[int32](() -> {
        xs[0] = nil
        return 1
    })
    if a == nil { return 0 }
    let matched = lazy is {Value: 1}
    return a.Value
}
var xs = []C?{C{}}
Console.WriteLine(Run(ref xs[0], xs))`, "GS0158@13:14", "reject", "", "R16"}
            yield []object{"t13_5231_string_length_in_a_property_pattern_R16", `import System

class C {
    var Value int32 = 1
}
func Run(ref a C?, xs []C?, s string) int32 {
    if a == nil { return 0 }
    let matched = s is {Length: 3}
    return a.Value
}
var xs = []C?{C{}}
Console.WriteLine(Run(ref xs[0], xs, "abc"))`, "", "run", "1", "R16"}
            yield []object{
                "u01_5532_observable_collection_indexer_set_kills_a_closure_assigned_local_R17",
                `import System
import System.Collections.Generic
import System.Text
import System.Collections.ObjectModel

class C {
    var Value int32 = 1
}
class Animal { var Name string = "a" }
class Box {
    var Pet Animal?
    init(p Animal?) { Pet = p }
}
class Holder {
    var Callback () -> void = func() { }
}
func Check(h Holder) bool {
    h.Callback()
    return true
}
func Wipe(b Box) bool {
    b.Pet = nil
    return true
}
class G {
    var Clear () -> void = func() { }
    prop P int32 {
        get {
            Clear()
            return 1
        }
    }
}
func Run() int32 {
    var x C? = C{}
    let oc = ObservableCollection[int32]()
    oc.Add(1)
    oc.CollectionChanged += (s, e) -> { x = nil }
    if x == nil { return 0 }
    oc[0] = 5
    return x.Value
}
Console.WriteLine(Run())`,
                "GS0158@41:14",
                "reject",
                "",
                "R17"
            }
            yield []object{"u02_5532_list_indexer_set_keeps_a_closure_assigned_local_R17", `import System
import System.Collections.Generic
import System.Text
import System.Collections.ObjectModel

class C {
    var Value int32 = 1
}
class Animal { var Name string = "a" }
class Box {
    var Pet Animal?
    init(p Animal?) { Pet = p }
}
class Holder {
    var Callback () -> void = func() { }
}
func Check(h Holder) bool {
    h.Callback()
    return true
}
func Wipe(b Box) bool {
    b.Pet = nil
    return true
}
class G {
    var Clear () -> void = func() { }
    prop P int32 {
        get {
            Clear()
            return 1
        }
    }
}
func Run() int32 {
    var x C? = C{}
    let clear = func() { x = nil }
    let list = List[int32]{1, 2}
    if x == nil { return 0 }
    list[0] = 5
    return x.Value + list[0]
}
Console.WriteLine(Run())`, "", "run", "6", "R17"}
            yield []object{"u04_5532_dictionary_indexer_get_runs_the_key_code_R17", `import System
import System.Collections.Generic
import System.Text
import System.Collections.ObjectModel

class C {
    var Value int32 = 1
}
class Animal { var Name string = "a" }
class Box {
    var Pet Animal?
    init(p Animal?) { Pet = p }
}
class Holder {
    var Callback () -> void = func() { }
}
func Check(h Holder) bool {
    h.Callback()
    return true
}
func Wipe(b Box) bool {
    b.Pet = nil
    return true
}
class G {
    var Clear () -> void = func() { }
    prop P int32 {
        get {
            Clear()
            return 1
        }
    }
}
class Key {
    var Hook () -> void = func() { }
    override func GetHashCode() int32 {
        Hook()
        return 1
    }
    override func Equals(other object?) bool -> true
}
func Run() int32 {
    var x C? = C{}
    let key = Key()
    let d = Dictionary[Key, int32]()
    d[key] = 7
    key.Hook = func() { x = nil }
    if x == nil { return 0 }
    let v = d[key]
    return x.Value + v
}
Console.WriteLine(Run())`, "GS0158@50:14", "reject", "", "R17"}
            yield []object{"u05_5532_string_indexer_keeps_a_closure_assigned_local_R17", `import System
import System.Collections.Generic
import System.Text
import System.Collections.ObjectModel

class C {
    var Value int32 = 1
}
class Animal { var Name string = "a" }
class Box {
    var Pet Animal?
    init(p Animal?) { Pet = p }
}
class Holder {
    var Callback () -> void = func() { }
}
func Check(h Holder) bool {
    h.Callback()
    return true
}
func Wipe(b Box) bool {
    b.Pet = nil
    return true
}
class G {
    var Clear () -> void = func() { }
    prop P int32 {
        get {
            Clear()
            return 1
        }
    }
}
func Run(s string) int32 {
    var x C? = C{}
    let clear = func() { x = nil }
    if x == nil { return 0 }
    let c = s[0]
    return x.Value + cast[int32](c)
}
Console.WriteLine(Run("a"))`, "", "run", "98", "R17"}
            yield []object{"u06_5532_string_builder_length_set_keeps_a_closure_assigned_local_R17", `import System
import System.Collections.Generic
import System.Text
import System.Collections.ObjectModel

class C {
    var Value int32 = 1
}
class Animal { var Name string = "a" }
class Box {
    var Pet Animal?
    init(p Animal?) { Pet = p }
}
class Holder {
    var Callback () -> void = func() { }
}
func Check(h Holder) bool {
    h.Callback()
    return true
}
func Wipe(b Box) bool {
    b.Pet = nil
    return true
}
class G {
    var Clear () -> void = func() { }
    prop P int32 {
        get {
            Clear()
            return 1
        }
    }
}
func Run(sb StringBuilder) int32 {
    var x C? = C{}
    let clear = func() { x = nil }
    if x == nil { return 0 }
    sb.Length = 1
    return x.Value + sb.Length
}
Console.WriteLine(Run(StringBuilder("ab")))`, "", "run", "2", "R17"}
            yield []object{"u07_5532_string_builder_capacity_set_kills_R17", `import System
import System.Collections.Generic
import System.Text
import System.Collections.ObjectModel

class C {
    var Value int32 = 1
}
class Animal { var Name string = "a" }
class Box {
    var Pet Animal?
    init(p Animal?) { Pet = p }
}
class Holder {
    var Callback () -> void = func() { }
}
func Check(h Holder) bool {
    h.Callback()
    return true
}
func Wipe(b Box) bool {
    b.Pet = nil
    return true
}
class G {
    var Clear () -> void = func() { }
    prop P int32 {
        get {
            Clear()
            return 1
        }
    }
}
func Run(sb StringBuilder) int32 {
    var x C? = C{}
    let clear = func() { x = nil }
    if x == nil { return 0 }
    sb.Capacity = 64
    return x.Value
}
Console.WriteLine(Run(StringBuilder("ab")))`, "GS0158@39:14", "reject", "", "R17"}
            yield []object{"u08_5532_indexer_set_in_a_loop_R17", `import System
import System.Collections.Generic
import System.Text
import System.Collections.ObjectModel

class C {
    var Value int32 = 1
}
class Animal { var Name string = "a" }
class Box {
    var Pet Animal?
    init(p Animal?) { Pet = p }
}
class Holder {
    var Callback () -> void = func() { }
}
func Check(h Holder) bool {
    h.Callback()
    return true
}
func Wipe(b Box) bool {
    b.Pet = nil
    return true
}
class G {
    var Clear () -> void = func() { }
    prop P int32 {
        get {
            Clear()
            return 1
        }
    }
}
func Run(n int32) int32 {
    var x C? = C{}
    let oc = ObservableCollection[int32]()
    oc.Add(1)
    oc.CollectionChanged += (s, e) -> { x = nil }
    if x == nil { return 0 }
    var total int32 = 0
    for var i = 0; i < n; i++ {
        oc[0] = i
        total = total + x.Value
    }
    return total
}
Console.WriteLine(Run(2))`, "GS0158@43:27", "reject", "", "R17"}
            yield []object{"u09_5532_span_indexer_write_goes_through_the_ref_getter_R17", `import System
import System.Collections.Generic
import System.Text
import System.Collections.ObjectModel

class C {
    var Value int32 = 1
}
class Animal { var Name string = "a" }
class Box {
    var Pet Animal?
    init(p Animal?) { Pet = p }
}
class Holder {
    var Callback () -> void = func() { }
}
func Check(h Holder) bool {
    h.Callback()
    return true
}
func Wipe(b Box) bool {
    b.Pet = nil
    return true
}
class G {
    var Clear () -> void = func() { }
    prop P int32 {
        get {
            Clear()
            return 1
        }
    }
}
func Run() int32 {
    var x C? = C{}
    let clear = func() { x = nil }
    var arr = []int32{1, 2}
    let span = Span[int32](arr)
    if x == nil { return 0 }
    span[0] = 5
    return x.Value + arr[0]
}
Console.WriteLine(Run())`, "", "run", "6", "R17"}
            yield []object{"u10_5532_erased_generic_list_indexer_goes_through_the_interface_R17", `import System
import System.Collections.Generic
import System.Text
import System.Collections.ObjectModel

class C {
    var Value int32 = 1
}
class Animal { var Name string = "a" }
class Box {
    var Pet Animal?
    init(p Animal?) { Pet = p }
}
class Holder {
    var Callback () -> void = func() { }
}
func Check(h Holder) bool {
    h.Callback()
    return true
}
func Wipe(b Box) bool {
    b.Pet = nil
    return true
}
class G {
    var Clear () -> void = func() { }
    prop P int32 {
        get {
            Clear()
            return 1
        }
    }
}
func Run[T](items List[T]) int32 {
    var x C? = C{}
    let clear = func() { x = nil }
    if x == nil { return 0 }
    let first = items[0]
    return x.Value
}
Console.WriteLine(Run[int32](List[int32]{1}))`, "GS0158@39:14", "reject", "", "R17"}
            yield []object{"u11_5532_generic_span_read_keeps_the_fact_R17", `import System
import System.Collections.Generic
import System.Text
import System.Collections.ObjectModel

class C {
    var Value int32 = 1
}
class Animal { var Name string = "a" }
class Box {
    var Pet Animal?
    init(p Animal?) { Pet = p }
}
class Holder {
    var Callback () -> void = func() { }
}
func Check(h Holder) bool {
    h.Callback()
    return true
}
func Wipe(b Box) bool {
    b.Pet = nil
    return true
}
class G {
    var Clear () -> void = func() { }
    prop P int32 {
        get {
            Clear()
            return 1
        }
    }
}
func Run[T](items Span[T]) int32 {
    var x C? = C{}
    let clear = func() { x = nil }
    if x == nil { return 0 }
    let first = items[0]
    return x.Value
}
var arr = []int32{1, 2}
Console.WriteLine(Run[int32](Span[int32](arr)))`, "", "run", "1", "R17"}
            yield []object{"u12_5532_generic_list_write_keeps_the_fact_R17", `import System
import System.Collections.Generic
import System.Text
import System.Collections.ObjectModel

class C {
    var Value int32 = 1
}
class Animal { var Name string = "a" }
class Box {
    var Pet Animal?
    init(p Animal?) { Pet = p }
}
class Holder {
    var Callback () -> void = func() { }
}
func Check(h Holder) bool {
    h.Callback()
    return true
}
func Wipe(b Box) bool {
    b.Pet = nil
    return true
}
class G {
    var Clear () -> void = func() { }
    prop P int32 {
        get {
            Clear()
            return 1
        }
    }
}
func Run[T](items List[T], value T) int32 {
    var x C? = C{}
    let clear = func() { x = nil }
    if x == nil { return 0 }
    items[0] = value
    return x.Value
}
Console.WriteLine(Run[int32](List[int32]{1}, 5))`, "", "run", "1", "R17"}
            yield []object{"u13_5532_list_indexer_get_keeps_a_closure_assigned_local_R17", `import System
import System.Collections.Generic
import System.Text
import System.Collections.ObjectModel

class C {
    var Value int32 = 1
}
class Animal { var Name string = "a" }
class Box {
    var Pet Animal?
    init(p Animal?) { Pet = p }
}
class Holder {
    var Callback () -> void = func() { }
}
func Check(h Holder) bool {
    h.Callback()
    return true
}
func Wipe(b Box) bool {
    b.Pet = nil
    return true
}
class G {
    var Clear () -> void = func() { }
    prop P int32 {
        get {
            Clear()
            return 1
        }
    }
}
func Run() int32 {
    var x C? = C{}
    let clear = func() { x = nil }
    let list = List[int32]{1, 2}
    if x == nil { return 0 }
    let first = list[0]
    return x.Value + first
}
Console.WriteLine(Run())`, "", "run", "2", "R17"}
            yield []object{"w01_5534_call_in_a_condition_kills_in_the_then_branch_R18", `import System
import System.Collections.Generic
import System.Text
import System.Collections.ObjectModel

class C {
    var Value int32 = 1
}
class Animal { var Name string = "a" }
class Box {
    var Pet Animal?
    init(p Animal?) { Pet = p }
}
class Holder {
    var Callback () -> void = func() { }
}
func Check(h Holder) bool {
    h.Callback()
    return true
}
func Wipe(b Box) bool {
    b.Pet = nil
    return true
}
class G {
    var Clear () -> void = func() { }
    prop P int32 {
        get {
            Clear()
            return 1
        }
    }
}
func Run() int32 {
    var x C? = C{}
    let h = Holder{}
    h.Callback = func() { x = nil }
    if x == nil { return 0 }
    if Check(h) {
        return x.Value
    }
    return 2
}
Console.WriteLine(Run())`, "GS0158@40:18", "reject", "", "R18"}
            yield []object{"w02_5534_imported_getter_in_a_condition_kills_in_the_then_branch_R18", `import System
import System.Collections.Generic
import System.Text
import System.Collections.ObjectModel

class C {
    var Value int32 = 1
}
class Animal { var Name string = "a" }
class Box {
    var Pet Animal?
    init(p Animal?) { Pet = p }
}
class Holder {
    var Callback () -> void = func() { }
}
func Check(h Holder) bool {
    h.Callback()
    return true
}
func Wipe(b Box) bool {
    b.Pet = nil
    return true
}
class G {
    var Clear () -> void = func() { }
    prop P int32 {
        get {
            Clear()
            return 1
        }
    }
}
func Run() int32 {
    var x C? = C{}
    let lazy = Lazy[int32](() -> {
        x = nil
        return 1
    })
    if x == nil { return 0 }
    if lazy.Value > 0 {
        return x.Value
    }
    return 2
}
Console.WriteLine(Run())`, "GS0158@42:18", "reject", "", "R18"}
            yield []object{"w03_5534_source_getter_in_a_condition_kills_in_the_then_branch_R18", `import System
import System.Collections.Generic
import System.Text
import System.Collections.ObjectModel

class C {
    var Value int32 = 1
}
class Animal { var Name string = "a" }
class Box {
    var Pet Animal?
    init(p Animal?) { Pet = p }
}
class Holder {
    var Callback () -> void = func() { }
}
func Check(h Holder) bool {
    h.Callback()
    return true
}
func Wipe(b Box) bool {
    b.Pet = nil
    return true
}
class G {
    var Clear () -> void = func() { }
    prop P int32 {
        get {
            Clear()
            return 1
        }
    }
}
func Run() int32 {
    var x C? = C{}
    let g = G()
    g.Clear = func() { x = nil }
    if x == nil { return 0 }
    if g.P > 0 {
        return x.Value
    }
    return 2
}
Console.WriteLine(Run())`, "GS0158@40:18", "reject", "", "R18"}
            yield []object{"w04_5534_getter_in_a_condition_kills_in_the_else_branch_R18", `import System
import System.Collections.Generic
import System.Text
import System.Collections.ObjectModel

class C {
    var Value int32 = 1
}
class Animal { var Name string = "a" }
class Box {
    var Pet Animal?
    init(p Animal?) { Pet = p }
}
class Holder {
    var Callback () -> void = func() { }
}
func Check(h Holder) bool {
    h.Callback()
    return true
}
func Wipe(b Box) bool {
    b.Pet = nil
    return true
}
class G {
    var Clear () -> void = func() { }
    prop P int32 {
        get {
            Clear()
            return 1
        }
    }
}
func Run() int32 {
    var x C? = C{}
    let lazy = Lazy[int32](() -> {
        x = nil
        return 1
    })
    if x == nil { return 0 }
    if lazy.Value > 5 {
        return 3
    } else {
        return x.Value
    }
}
Console.WriteLine(Run())`, "GS0158@44:18", "reject", "", "R18"}
            yield []object{"w05_5534_plain_condition_keeps_the_fact_R18", `import System
import System.Collections.Generic
import System.Text
import System.Collections.ObjectModel

class C {
    var Value int32 = 1
}
class Animal { var Name string = "a" }
class Box {
    var Pet Animal?
    init(p Animal?) { Pet = p }
}
class Holder {
    var Callback () -> void = func() { }
}
func Check(h Holder) bool {
    h.Callback()
    return true
}
func Wipe(b Box) bool {
    b.Pet = nil
    return true
}
class G {
    var Clear () -> void = func() { }
    prop P int32 {
        get {
            Clear()
            return 1
        }
    }
}
func Run(flag bool) int32 {
    var x C? = C{}
    let clear = func() { x = nil }
    if x == nil { return 0 }
    if flag {
        return x.Value
    }
    return 2
}
Console.WriteLine(Run(true))`, "", "run", "1", "R18"}
            yield []object{"w06_5534_call_in_a_condition_with_an_initializer_R18", `import System
import System.Collections.Generic
import System.Text
import System.Collections.ObjectModel

class C {
    var Value int32 = 1
}
class Animal { var Name string = "a" }
class Box {
    var Pet Animal?
    init(p Animal?) { Pet = p }
}
class Holder {
    var Callback () -> void = func() { }
}
func Check(h Holder) bool {
    h.Callback()
    return true
}
func Wipe(b Box) bool {
    b.Pet = nil
    return true
}
class G {
    var Clear () -> void = func() { }
    prop P int32 {
        get {
            Clear()
            return 1
        }
    }
}
func Run() int32 {
    var x C? = C{}
    let h = Holder{}
    h.Callback = func() { x = nil }
    if x == nil { return 0 }
    if var n = 1; Check(h) {
        return x.Value + n
    }
    return 2
}
Console.WriteLine(Run())`, "GS0158@40:18", "reject", "", "R18"}
            yield []object{"w07_5534_stable_getter_in_a_condition_keeps_the_fact_R18", `import System
import System.Collections.Generic
import System.Text
import System.Collections.ObjectModel

class C {
    var Value int32 = 1
}
class Animal { var Name string = "a" }
class Box {
    var Pet Animal?
    init(p Animal?) { Pet = p }
}
class Holder {
    var Callback () -> void = func() { }
}
func Check(h Holder) bool {
    h.Callback()
    return true
}
func Wipe(b Box) bool {
    b.Pet = nil
    return true
}
class G {
    var Clear () -> void = func() { }
    prop P int32 {
        get {
            Clear()
            return 1
        }
    }
}
func Run(s string) int32 {
    var x C? = C{}
    let clear = func() { x = nil }
    if x == nil { return 0 }
    if s.Length > 0 {
        return x.Value
    }
    return 2
}
Console.WriteLine(Run("ab"))`, "", "run", "1", "R18"}
            yield []object{"w08_5534_member_path_stays_rejected_R18", `import System
import System.Collections.ObjectModel

class C {
    var Value int32 = 1
}
class Animal { var Name string = "a" }
class Box {
    var Pet Animal?
    init(p Animal?) { Pet = p }
}
class Holder {
    var Callback () -> void = func() { }
}
func Check(h Holder) bool {
    h.Callback()
    return true
}
func Wipe(b Box) bool {
    b.Pet = nil
    return true
}
class G {
    var Clear () -> void = func() { }
    prop P int32 {
        get {
            Clear()
            return 1
        }
    }
}
func Run(b Box) string {
    if b.Pet == nil { return "" }
    if Wipe(b) {
        return b.Pet.Name
    }
    return "z"
}
Console.WriteLine(Run(Box(Animal())))`, "GS0158@35:22", "reject", "", "R18"}
            yield []object{"w09_5534_test_after_the_call_still_narrows_the_branch_R18", `import System
import System.Collections.Generic
import System.Text
import System.Collections.ObjectModel

class C {
    var Value int32 = 1
}
class Animal { var Name string = "a" }
class Box {
    var Pet Animal?
    init(p Animal?) { Pet = p }
}
class Holder {
    var Callback () -> void = func() { }
}
func Check(h Holder) bool {
    h.Callback()
    return true
}
func Wipe(b Box) bool {
    b.Pet = nil
    return true
}
class G {
    var Clear () -> void = func() { }
    prop P int32 {
        get {
            Clear()
            return 1
        }
    }
}
func Run() int32 {
    var x C? = C{}
    let h = Holder{}
    h.Callback = func() { x = nil }
    if Check(h) && x != nil {
        return x.Value
    }
    return 2
}
Console.WriteLine(Run())`, "", "run", "2", "R18"}
            yield []object{"w10_5534_assignment_in_a_condition_kills_in_the_branch_R18", `import System
import System.Collections.Generic
import System.Text
import System.Collections.ObjectModel

class C {
    var Value int32 = 1
}
class Animal { var Name string = "a" }
class Box {
    var Pet Animal?
    init(p Animal?) { Pet = p }
}
class Holder {
    var Callback () -> void = func() { }
}
func Check(h Holder) bool {
    h.Callback()
    return true
}
func Wipe(b Box) bool {
    b.Pet = nil
    return true
}
class G {
    var Clear () -> void = func() { }
    prop P int32 {
        get {
            Clear()
            return 1
        }
    }
}
func Run() int32 {
    var x C? = C{}
    if x == nil { return 0 }
    if (x = nil) == nil {
        return x.Value
    }
    return 2
}
Console.WriteLine(Run())`, "GS0158@38:18", "reject", "", "R18"}
            yield []object{"w11_5534_type_test_after_the_call_narrows_the_branch_R18", `import System
import System.Collections.Generic
import System.Text
import System.Collections.ObjectModel

class C {
    var Value int32 = 1
}
class Animal { var Name string = "a" }
class Box {
    var Pet Animal?
    init(p Animal?) { Pet = p }
}
class Holder {
    var Callback () -> void = func() { }
}
func Check(h Holder) bool {
    h.Callback()
    return true
}
func Wipe(b Box) bool {
    b.Pet = nil
    return true
}
class G {
    var Clear () -> void = func() { }
    prop P int32 {
        get {
            Clear()
            return 1
        }
    }
}
func Run() int32 {
    var x C? = C{}
    let h = Holder{}
    h.Callback = func() { x = nil }
    if x == nil { return 0 }
    if Check(h) && x is C {
        return x.Value
    }
    return 2
}
Console.WriteLine(Run())`, "", "run", "2", "R18"}
            yield []object{"w12_5534_type_test_after_the_call_with_an_initializer_R18", `import System
import System.Collections.Generic
import System.Text
import System.Collections.ObjectModel

class C {
    var Value int32 = 1
}
class Animal { var Name string = "a" }
class Box {
    var Pet Animal?
    init(p Animal?) { Pet = p }
}
class Holder {
    var Callback () -> void = func() { }
}
func Check(h Holder) bool {
    h.Callback()
    return true
}
func Wipe(b Box) bool {
    b.Pet = nil
    return true
}
class G {
    var Clear () -> void = func() { }
    prop P int32 {
        get {
            Clear()
            return 1
        }
    }
}
func Run() int32 {
    var x C? = C{}
    let h = Holder{}
    h.Callback = func() { x = nil }
    if x == nil { return 0 }
    if var n = 1; Check(h) && x is C {
        return x.Value + n
    }
    return 2
}
Console.WriteLine(Run())`, "", "run", "2", "R18"}
            yield []object{"w13_5534_callable_alias_assigned_after_its_call_R18", `import System
import System.Collections.Generic
import System.Text
import System.Collections.ObjectModel

class C {
    var Value int32 = 1
}
class Animal { var Name string = "a" }
class Box {
    var Pet Animal?
    init(p Animal?) { Pet = p }
}
class Holder {
    var Callback () -> void = func() { }
}
func Check(h Holder) bool {
    h.Callback()
    return true
}
func Wipe(b Box) bool {
    b.Pet = nil
    return true
}
class G {
    var Clear () -> void = func() { }
    prop P int32 {
        get {
            Clear()
            return 1
        }
    }
}
func Run(callback () -> bool) int32 {
    var x C? = C{}
    let clear = func() { x = nil }
    var action = callback
    if x == nil { return 0 }
    if action() && (action = callback) is {} a {
        return x.Value
    }
    return 2
}
Console.WriteLine(Run(() -> true))`, "", "run", "1", "R18"}
            yield []object{"w14_5534_callable_alias_assigned_after_its_call_with_an_initializer_R18", `import System
import System.Collections.Generic
import System.Text
import System.Collections.ObjectModel

class C {
    var Value int32 = 1
}
class Animal { var Name string = "a" }
class Box {
    var Pet Animal?
    init(p Animal?) { Pet = p }
}
class Holder {
    var Callback () -> void = func() { }
}
func Check(h Holder) bool {
    h.Callback()
    return true
}
func Wipe(b Box) bool {
    b.Pet = nil
    return true
}
class G {
    var Clear () -> void = func() { }
    prop P int32 {
        get {
            Clear()
            return 1
        }
    }
}
func Run(callback () -> bool) int32 {
    var x C? = C{}
    let clear = func() { x = nil }
    var action = callback
    if x == nil { return 0 }
    if var n = 1; action() && (action = callback) is {} a {
        return x.Value + n
    }
    return 2
}
Console.WriteLine(Run(() -> true))`, "", "run", "2", "R18"}
            yield []object{"w15_5534_closure_created_in_a_condition_keeps_a_member_path_R18", `import System
import System.Collections.Generic
import System.Text
import System.Collections.ObjectModel

class C {
    var Value int32 = 1
}
class Animal { var Name string = "a" }
class Box {
    var Pet Animal?
    init(p Animal?) { Pet = p }
}
class Holder {
    var Callback () -> void = func() { }
}
func Check(h Holder) bool {
    h.Callback()
    return true
}
func Wipe(b Box) bool {
    b.Pet = nil
    return true
}
class G {
    var Clear () -> void = func() { }
    prop P int32 {
        get {
            Clear()
            return 1
        }
    }
}
class Crate {
    let Pet Animal?
    init(p Animal?) { Pet = p }
}
func Run(b Crate) string {
    var action () -> void = func() { }
    if b.Pet == nil { return "" }
    if (action = func() { Console.WriteLine("hello") }) is {} a {
        return b.Pet.Name
    }
    return "z"
}
Console.WriteLine(Run(Crate(Animal())))`, "", "run", "a", "R18"}
            yield []object{"w16_5534_closure_created_in_a_statement_keeps_a_member_path_R18", `import System
import System.Collections.Generic
import System.Text
import System.Collections.ObjectModel

class C {
    var Value int32 = 1
}
class Animal { var Name string = "a" }
class Box {
    var Pet Animal?
    init(p Animal?) { Pet = p }
}
class Holder {
    var Callback () -> void = func() { }
}
func Check(h Holder) bool {
    h.Callback()
    return true
}
func Wipe(b Box) bool {
    b.Pet = nil
    return true
}
class G {
    var Clear () -> void = func() { }
    prop P int32 {
        get {
            Clear()
            return 1
        }
    }
}
class Crate {
    let Pet Animal?
    init(p Animal?) { Pet = p }
}
func Run(b Crate) string {
    var action () -> void = func() { }
    if b.Pet == nil { return "" }
    action = func() { Console.WriteLine("hello") }
    return b.Pet.Name
}
Console.WriteLine(Run(Crate(Animal())))`, "", "run", "a", "R18"}
            yield []object{"w17_5534_type_test_after_the_call_narrows_a_member_path_R18", `import System
import System.Collections.Generic
import System.Text
import System.Collections.ObjectModel

class C {
    var Value int32 = 1
}
class Animal { var Name string = "a" }
class Box {
    var Pet Animal?
    init(p Animal?) { Pet = p }
}
class Holder {
    var Callback () -> void = func() { }
}
func Check(h Holder) bool {
    h.Callback()
    return true
}
func Wipe(b Box) bool {
    b.Pet = nil
    return true
}
class G {
    var Clear () -> void = func() { }
    prop P int32 {
        get {
            Clear()
            return 1
        }
    }
}
class Crate {
    let Pet Animal?
    init(p Animal?) { Pet = p }
}
func Run(b Crate) string {
    if b.Pet == nil { return "" }
    if Wipe(Box(nil)) && b.Pet is Animal {
        return b.Pet.Name
    }
    return "z"
}
Console.WriteLine(Run(Crate(Animal())))`, "", "run", "a", "R18"}
            yield []object{"w18_5534_subtype_fact_is_not_restored_by_a_stale_type_test_R18", `import System
import System.Collections.Generic
import System.Text
import System.Collections.ObjectModel

class C {
    var Value int32 = 1
}
class Animal { var Name string = "a" }
class Box {
    var Pet Animal?
    init(p Animal?) { Pet = p }
}
class Holder {
    var Callback () -> void = func() { }
}
func Check(h Holder) bool {
    h.Callback()
    return true
}
func Wipe(b Box) bool {
    b.Pet = nil
    return true
}
class G {
    var Clear () -> void = func() { }
    prop P int32 {
        get {
            Clear()
            return 1
        }
    }
}
open class Pet {}
class Dog : Pet {}
class Cat : Pet { func Meow() int32 { return 7 } }
func Run() int32 {
    var x Pet? = Dog()
    let h = Holder{}
    h.Callback = func() { x = Cat() }
    if x !is Dog { return 0 }
    if Check(h) && x is Cat {
        return x.Meow()
    }
    return 2
}
Console.WriteLine(Run())`, "", "run", "7", "R18"}
            yield []object{"w19_5534_nullable_value_is_not_restored_by_a_stale_type_test_R18", `import System
import System.Collections.Generic
import System.Text
import System.Collections.ObjectModel

class C {
    var Value int32 = 1
}
class Animal { var Name string = "a" }
class Box {
    var Pet Animal?
    init(p Animal?) { Pet = p }
}
class Holder {
    var Callback () -> void = func() { }
}
func Check(h Holder) bool {
    h.Callback()
    return true
}
func Wipe(b Box) bool {
    b.Pet = nil
    return true
}
class G {
    var Clear () -> void = func() { }
    prop P int32 {
        get {
            Clear()
            return 1
        }
    }
}
func Run() int32 {
    var x int32? = 5
    let h = Holder{}
    h.Callback = func() { x = nil }
    if x == nil { return 0 }
    if Check(h) && x is int32 {
        return x
    }
    return 2
}
Console.WriteLine(Run())`, "", "run", "2", "R18"}
            yield []object{"w20_5534_condition_in_the_then_branch_does_not_reach_the_else_branch_R18", `import System
import System.Collections.Generic
import System.Text
import System.Collections.ObjectModel

class C {
    var Value int32 = 1
}
class Animal { var Name string = "a" }
class Box {
    var Pet Animal?
    init(p Animal?) { Pet = p }
}
class Holder {
    var Callback () -> void = func() { }
}
func Check(h Holder) bool {
    h.Callback()
    return true
}
func Wipe(b Box) bool {
    b.Pet = nil
    return true
}
class G {
    var Clear () -> void = func() { }
    prop P int32 {
        get {
            Clear()
            return 1
        }
    }
}
func Run(flag bool) int32 {
    var x C? = C{}
    let h = Holder{}
    h.Callback = func() { x = nil }
    if x == nil { return 0 }
    if flag if Check(h) { /* Only the condition affects the tested path. */ } else { /* This path leaves the tested state unchanged. */ } else { return x.Value }
    return 2
}
Console.WriteLine(Run(false))`, "", "run", "1", "R18"}
            yield []object{"w21_5534_condition_in_the_then_branch_with_an_initializer_R18", `import System
import System.Collections.Generic
import System.Text
import System.Collections.ObjectModel

class C {
    var Value int32 = 1
}
class Animal { var Name string = "a" }
class Box {
    var Pet Animal?
    init(p Animal?) { Pet = p }
}
class Holder {
    var Callback () -> void = func() { }
}
func Check(h Holder) bool {
    h.Callback()
    return true
}
func Wipe(b Box) bool {
    b.Pet = nil
    return true
}
class G {
    var Clear () -> void = func() { }
    prop P int32 {
        get {
            Clear()
            return 1
        }
    }
}
func Run(flag bool) int32 {
    var x C? = C{}
    let h = Holder{}
    h.Callback = func() { x = nil }
    if x == nil { return 0 }
    if var n = 0; flag if Check(h) { /* Only the condition affects the tested path. */ } else { /* This path leaves the tested state unchanged. */ } else { return x.Value + n }
    return 2
}
Console.WriteLine(Run(false))`, "", "run", "1", "R18"}
            yield []object{
                "w22_5534_condition_in_a_braced_then_branch_does_not_reach_the_else_branch_R18",
                `import System
import System.Collections.Generic
import System.Text
import System.Collections.ObjectModel

class C {
    var Value int32 = 1
}
class Animal { var Name string = "a" }
class Box {
    var Pet Animal?
    init(p Animal?) { Pet = p }
}
class Holder {
    var Callback () -> void = func() { }
}
func Check(h Holder) bool {
    h.Callback()
    return true
}
func Wipe(b Box) bool {
    b.Pet = nil
    return true
}
class G {
    var Clear () -> void = func() { }
    prop P int32 {
        get {
            Clear()
            return 1
        }
    }
}
func Run(flag bool) int32 {
    var x C? = C{}
    let h = Holder{}
    h.Callback = func() { x = nil }
    if x == nil { return 0 }
    if flag {
        if Check(h) { /* Only the condition affects the tested path. */ } else { /* This path leaves the tested state unchanged. */ }
    } else {
        return x.Value
    }
    return 2
}
Console.WriteLine(Run(false))`,
                "",
                "run",
                "1",
                "R18"
            }
            yield []object{"w23_5534_property_pattern_after_the_call_narrows_the_branch_R18", `import System
import System.Collections.Generic
import System.Text
import System.Collections.ObjectModel

class C {
    var Value int32 = 1
}
class Animal { var Name string = "a" }
class Box {
    var Pet Animal?
    init(p Animal?) { Pet = p }
}
class Holder {
    var Callback () -> void = func() { }
}
func Check(h Holder) bool {
    h.Callback()
    return true
}
func Wipe(b Box) bool {
    b.Pet = nil
    return true
}
class G {
    var Clear () -> void = func() { }
    prop P int32 {
        get {
            Clear()
            return 1
        }
    }
}
func Run(flag bool) int32 {
    var x C? = C{}
    let h = Holder{}
    h.Callback = func() { x = nil }
    if x == nil { return 0 }
    if Check(h) && x is {} {
        return x.Value
    }
    return 2
}
Console.WriteLine(Run(true))`, "", "run", "2", "R18"}
            yield []object{"w24_5534_property_pattern_after_the_call_with_an_initializer_R18", `import System
import System.Collections.Generic
import System.Text
import System.Collections.ObjectModel

class C {
    var Value int32 = 1
}
class Animal { var Name string = "a" }
class Box {
    var Pet Animal?
    init(p Animal?) { Pet = p }
}
class Holder {
    var Callback () -> void = func() { }
}
func Check(h Holder) bool {
    h.Callback()
    return true
}
func Wipe(b Box) bool {
    b.Pet = nil
    return true
}
class G {
    var Clear () -> void = func() { }
    prop P int32 {
        get {
            Clear()
            return 1
        }
    }
}
func Run(flag bool) int32 {
    var x C? = C{}
    let h = Holder{}
    h.Callback = func() { x = nil }
    if x == nil { return 0 }
    if var n = 0; Check(h) && x is {} {
        return x.Value + n
    }
    return 2
}
Console.WriteLine(Run(true))`, "", "run", "2", "R18"}
            yield []object{"w25_5534_type_test_whose_getter_removes_the_fact_is_not_restored_R18", `import System
import System.Collections.Generic
import System.Text
import System.Collections.ObjectModel

class C {
    var Value int32 = 1
}
class Animal { var Name string = "a" }
class Box {
    var Pet Animal?
    init(p Animal?) { Pet = p }
}
class Holder {
    var Callback () -> void = func() { }
}
func Check(h Holder) bool {
    h.Callback()
    return true
}
func Wipe(b Box) bool {
    b.Pet = nil
    return true
}
class G {
    var Clear () -> void = func() { }
    prop P int32 {
        get {
            Clear()
            return 1
        }
    }
}
class D {
    var Clear () -> void = func() { }
    var Value int32 = 1
    prop P int32 {
        get {
            Clear()
            return 1
        }
    }
}
func Run() int32 {
    let d = D{}
    var x D? = d
    d.Clear = func() { x = nil }
    if x == nil { return 0 }
    if x is D { P: 1 } {
        return x.Value
    }
    return 2
}
Console.WriteLine(Run())`, "GS0158@50:18", "reject", "", "R18"}
            yield []object{"w26_5534_property_pattern_whose_getter_removes_the_fact_is_not_restored_R18", `import System
import System.Collections.Generic
import System.Text
import System.Collections.ObjectModel

class C {
    var Value int32 = 1
}
class Animal { var Name string = "a" }
class Box {
    var Pet Animal?
    init(p Animal?) { Pet = p }
}
class Holder {
    var Callback () -> void = func() { }
}
func Check(h Holder) bool {
    h.Callback()
    return true
}
func Wipe(b Box) bool {
    b.Pet = nil
    return true
}
class G {
    var Clear () -> void = func() { }
    prop P int32 {
        get {
            Clear()
            return 1
        }
    }
}
class D {
    var Clear () -> void = func() { }
    var Value int32 = 1
    prop P int32 {
        get {
            Clear()
            return 1
        }
    }
}
func Run() int32 {
    let d = D{}
    var x D? = d
    let h = Holder{}
    d.Clear = func() { x = nil }
    if x == nil { return 0 }
    if Check(h) && x is { P: 1 } {
        return x.Value
    }
    return 2
}
Console.WriteLine(Run())`, "GS0158@51:18", "reject", "", "R18"}
            yield []object{"w27_5534_type_test_whose_getter_removes_a_guarded_fact_narrows_nothing_R18", `import System
import System.Collections.Generic
import System.Text
import System.Collections.ObjectModel

class C {
    var Value int32 = 1
}
class Animal { var Name string = "a" }
class Box {
    var Pet Animal?
    init(p Animal?) { Pet = p }
}
class Holder {
    var Callback () -> void = func() { }
}
func Check(h Holder) bool {
    h.Callback()
    return true
}
func Wipe(b Box) bool {
    b.Pet = nil
    return true
}
class G {
    var Clear () -> void = func() { }
    prop P int32 {
        get {
            Clear()
            return 1
        }
    }
}
open class Pet { var Value int32 = 1 }
class Dog : Pet {
    var Clear () -> void = func() { }
    prop P int32 {
        get {
            Clear()
            return 1
        }
    }
}
func Run() int32 {
    let d = Dog{}
    var x Pet? = d
    d.Clear = func() { x = nil }
    if x == nil { return 0 }
    if x is Dog { P: 1 } {
        return x.Value
    }
    return 2
}
Console.WriteLine(Run())`, "GS0158@50:18", "reject", "", "R18"}
            yield []object{"w28_5534_type_test_whose_getter_removes_the_value_narrows_nothing_R18", `import System
import System.Collections.Generic
import System.Text
import System.Collections.ObjectModel

class C {
    var Value int32 = 1
}
class Animal { var Name string = "a" }
class Box {
    var Pet Animal?
    init(p Animal?) { Pet = p }
}
class Holder {
    var Callback () -> void = func() { }
}
func Check(h Holder) bool {
    h.Callback()
    return true
}
func Wipe(b Box) bool {
    b.Pet = nil
    return true
}
class G {
    var Clear () -> void = func() { }
    prop P int32 {
        get {
            Clear()
            return 1
        }
    }
}
open class Pet { var Value int32 = 1 }
class Dog : Pet {
    var Clear () -> void = func() { }
    prop P int32 {
        get {
            Clear()
            return 1
        }
    }
}
func Run() int32 {
    let d = Dog{}
    var x Pet? = d
    d.Clear = func() { x = nil }
    if x is Dog { P: 1 } {
        return x.Value
    }
    return 2
}
Console.WriteLine(Run())`, "GS0158@49:18", "reject", "", "R18"}
            yield []object{"w29_5534_getter_in_a_pattern_keeps_a_local_it_cannot_assign_R18", `import System
import System.Collections.Generic
import System.Text
import System.Collections.ObjectModel

class C {
    var Value int32 = 1
}
class Animal { var Name string = "a" }
class Box {
    var Pet Animal?
    init(p Animal?) { Pet = p }
}
class Holder {
    var Callback () -> void = func() { }
}
func Check(h Holder) bool {
    h.Callback()
    return true
}
func Wipe(b Box) bool {
    b.Pet = nil
    return true
}
class G {
    var Clear () -> void = func() { }
    prop P int32 {
        get {
            Clear()
            return 1
        }
    }
}
open class Pet { var Value int32 = 1 }
class Dog : Pet {
    var Clear () -> void = func() { }
    prop P int32 {
        get {
            Clear()
            return 1
        }
    }
}
func Run() int32 {
    let d = Dog{}
    let x Pet? = d
    if x is Dog { P: 1 } {
        return x.Value
    }
    return 2
}
Console.WriteLine(Run())`, "", "run", "1", "R18"}
            yield []object{"w30_5534_constant_pattern_whose_call_removes_the_value_narrows_nothing_R18", `import System
import System.Collections.Generic
import System.Text
import System.Collections.ObjectModel

class C {
    var Value int32 = 1
}
class Animal { var Name string = "a" }
class Box {
    var Pet Animal?
    init(p Animal?) { Pet = p }
}
class Holder {
    var Callback () -> void = func() { }
}
func Check(h Holder) bool {
    h.Callback()
    return true
}
func Wipe(b Box) bool {
    b.Pet = nil
    return true
}
class G {
    var Clear () -> void = func() { }
    prop P int32 {
        get {
            Clear()
            return 1
        }
    }
}
func Read(h Holder) string {
    h.Callback()
    return "abc"
}
func Run() int32 {
    var x string? = "abc"
    let h = Holder{}
    h.Callback = func() { x = nil }
    if x == nil { return 0 }
    if x is Read(h) {
        return x.Length
    }
    return 2
}
Console.WriteLine(Run())`, "GS0158@44:18", "reject", "", "R18"}
            yield []object{
                "w31_5534_condition_in_the_then_branch_of_if_let_does_not_reach_the_else_branch_R18",
                `import System
import System.Collections.Generic
import System.Text
import System.Collections.ObjectModel

class C {
    var Value int32 = 1
}
class Animal { var Name string = "a" }
class Box {
    var Pet Animal?
    init(p Animal?) { Pet = p }
}
class Holder {
    var Callback () -> void = func() { }
}
func Check(h Holder) bool {
    h.Callback()
    return true
}
func Wipe(b Box) bool {
    b.Pet = nil
    return true
}
class G {
    var Clear () -> void = func() { }
    prop P int32 {
        get {
            Clear()
            return 1
        }
    }
}
func Run() int32 {
    var x C? = C{}
    let maybe C? = nil
    let h = Holder{}
    h.Callback = func() { x = nil }
    if x == nil { return 0 }
    if let v = maybe if Check(h) { /* Only the condition affects the tested path. */ } else { /* This path leaves the tested state unchanged. */ } else { return x.Value }
    return 2
}
Console.WriteLine(Run())`,
                "",
                "run",
                "1",
                "R18"
            }
            yield []object{
                "w32_5534_condition_in_a_braced_then_branch_of_if_let_does_not_reach_the_else_branch_R18",
                `import System
import System.Collections.Generic
import System.Text
import System.Collections.ObjectModel

class C {
    var Value int32 = 1
}
class Animal { var Name string = "a" }
class Box {
    var Pet Animal?
    init(p Animal?) { Pet = p }
}
class Holder {
    var Callback () -> void = func() { }
}
func Check(h Holder) bool {
    h.Callback()
    return true
}
func Wipe(b Box) bool {
    b.Pet = nil
    return true
}
class G {
    var Clear () -> void = func() { }
    prop P int32 {
        get {
            Clear()
            return 1
        }
    }
}
func Run() int32 {
    var x C? = C{}
    let maybe C? = nil
    let h = Holder{}
    h.Callback = func() { x = nil }
    if x == nil { return 0 }
    if let v = maybe {
        if Check(h) { /* Only the condition affects the tested path. */ } else { /* This path leaves the tested state unchanged. */ }
    } else {
        return x.Value
    }
    return 2
}
Console.WriteLine(Run())`,
                "",
                "run",
                "1",
                "R18"
            }
            yield []object{"w33_5534_alias_assigned_after_a_test_keeps_the_test_R18", `import System
import System.Collections.Generic
import System.Text
import System.Collections.ObjectModel

class C {
    var Value int32 = 1
}
class Animal { var Name string = "a" }
class Box {
    var Pet Animal?
    init(p Animal?) { Pet = p }
}
class Holder {
    var Callback () -> void = func() { }
}
func Check(h Holder) bool {
    h.Callback()
    return true
}
func Wipe(b Box) bool {
    b.Pet = nil
    return true
}
class G {
    var Clear () -> void = func() { }
    prop P int32 {
        get {
            Clear()
            return 1
        }
    }
}
func Run(callback () -> string) int32 {
    var x string? = "abc"
    var action = callback
    let h = Holder{}
    h.Callback = func() { x = nil }
    if x == nil { return 0 }
    if Check(h) && (x is action()) && (action = func() string { return "" }) is {} a {
        return x.Length
    }
    return 2
}
Console.WriteLine(Run(() -> "abc"))`, "", "run", "2", "R18"}
            yield []object{
                "w34_5534_if_let_guard_fact_does_not_hide_the_outer_fact_for_the_else_branch_R18",
                `import System
import System.Collections.Generic
import System.Text
import System.Collections.ObjectModel

class C {
    var Value int32 = 1
}
class Animal { var Name string = "a" }
class Box {
    var Pet Animal?
    init(p Animal?) { Pet = p }
}
class Holder {
    var Callback () -> void = func() { }
}
func Check(h Holder) bool {
    h.Callback()
    return true
}
func Wipe(b Box) bool {
    b.Pet = nil
    return true
}
class G {
    var Clear () -> void = func() { }
    prop P int32 {
        get {
            Clear()
            return 1
        }
    }
}
open class Pet { var Value int32 = 1 }
class Dog : Pet { }
func Run() int32 {
    var x Pet? = Dog{}
    let maybe C? = nil
    let h = Holder{}
    h.Callback = func() { x = nil }
    if x == nil { return 0 }
    if let v = maybe && (x is Dog) if Check(h) { /* Only the condition affects the tested path. */ } else { /* This path leaves the tested state unchanged. */ } else { return x.Value }
    return 2
}
Console.WriteLine(Run())`,
                "",
                "run",
                "1",
                "R18"
            }
            yield []object{"w35_5534_alias_assigned_before_a_test_reaches_the_test_R18", `import System
import System.Collections.Generic
import System.Text
import System.Collections.ObjectModel

class C {
    var Value int32 = 1
}
class Animal { var Name string = "a" }
class Box {
    var Pet Animal?
    init(p Animal?) { Pet = p }
}
class Holder {
    var Callback () -> void = func() { }
}
func Check(h Holder) bool {
    h.Callback()
    return true
}
func Wipe(b Box) bool {
    b.Pet = nil
    return true
}
class G {
    var Clear () -> void = func() { }
    prop P int32 {
        get {
            Clear()
            return 1
        }
    }
}
func Run(callback () -> string) int32 {
    var x string? = "abc"
    var action = callback
    let h = Holder{}
    h.Callback = func() { x = nil }
    if x == nil { return 0 }
    if (action = func() string {
        x = nil
        return "abc"
    }) is {} a && (x is action()) {
        return x.Length
    }
    return 2
}
Console.WriteLine(Run(() -> "abc"))`, "GS0158@44:18", "reject", "", "R18"}
            yield []object{
                "w36_5534_static_read_of_a_type_with_a_call_initializer_in_a_condition_kills_R18",
                `import System

class C {
    var Value int32 = 1
}
class Animal { var Name string = "a" }
class Box {
    let Pet Animal?
    init(p Animal?) { Pet = p }
}
func Touch() int32 { return 5 }
class Trigger {
    shared {
        var Count int32 = Touch()
    }
}
class Lit {
    shared {
        var Count int32 = 5
    }
}
func Run(b Box) string {
    if b.Pet == nil { return "" }
    if Trigger.Count > 0 { return b.Pet.Name }
    return "z"
}
Console.WriteLine(Run(Box(Animal())))`,
                "GS0158@24:41",
                "reject",
                "",
                "R18"
            }
            yield []object{
                "w37_5534_static_read_of_a_literal_only_type_in_a_condition_keeps_the_fact_R18",
                `import System

class C {
    var Value int32 = 1
}
class Animal { var Name string = "a" }
class Box {
    let Pet Animal?
    init(p Animal?) { Pet = p }
}
func Touch() int32 { return 5 }
class Trigger {
    shared {
        var Count int32 = Touch()
    }
}
class Lit {
    shared {
        var Count int32 = 5
    }
}
func Run(b Box) string {
    if b.Pet == nil { return "" }
    if Lit.Count > 0 { return b.Pet.Name }
    return "z"
}
Console.WriteLine(Run(Box(Animal())))`,
                "",
                "run",
                "a",
                "R18"
            }
            yield []object{"w38_5534_imported_indexer_in_a_condition_follows_the_stable_list_R18", `import System
import System.Collections.Generic
import System.Text
import System.Collections.ObjectModel

class C {
    var Value int32 = 1
}
class Animal { var Name string = "a" }
class Box {
    var Pet Animal?
    init(p Animal?) { Pet = p }
}
class Holder {
    var Callback () -> void = func() { }
}
func Check(h Holder) bool {
    h.Callback()
    return true
}
func Wipe(b Box) bool {
    b.Pet = nil
    return true
}
class G {
    var Clear () -> void = func() { }
    prop P int32 {
        get {
            Clear()
            return 1
        }
    }
}
func Run() int32 {
    var x C? = C{}
    let h = Holder{}
    h.Callback = func() { x = nil }
    let d = Dictionary[string, int32]{}
    d["a"] = 1
    let l = List[int32]{1}
    if x == nil { return 0 }
    if l[0] > 0 {
        let v = x.Value
    }
    if d["a"] > 0 {
        return x.Value
    }
    return 2
}
Console.WriteLine(Run())`, "GS0158@46:18", "reject", "", "R18"}
            yield []object{"w39_5534_initializer_effect_is_not_restored_for_the_else_branch_R18", `import System
import System.Collections.Generic
import System.Text
import System.Collections.ObjectModel

class C {
    var Value int32 = 1
}
class Animal { var Name string = "a" }
class Box {
    var Pet Animal?
    init(p Animal?) { Pet = p }
}
class Holder {
    var Callback () -> void = func() { }
}
func Check(h Holder) bool {
    h.Callback()
    return true
}
func Wipe(b Box) bool {
    b.Pet = nil
    return true
}
class G {
    var Clear () -> void = func() { }
    prop P int32 {
        get {
            Clear()
            return 1
        }
    }
}
func Clear(h Holder) int32 {
    h.Callback()
    return 1
}
func Get(h Holder) C? {
    h.Callback()
    return nil
}
func Run(flag bool) int32 {
    var x C? = C{}
    let h = Holder{}
    h.Callback = func() { x = nil }
    if x == nil { return 0 }
    if var n = Clear(h); flag {
        if Check(h) { /* Only the condition affects the tested path. */ } else { /* This path leaves the tested state unchanged. */ }
    } else {
        return x.Value
    }
    return 2
}
Console.WriteLine(Run(false))`, "GS0158@50:18", "reject", "", "R18"}
            yield []object{"w40_5534_initializer_effect_applies_before_the_branches_R18", `import System
import System.Collections.Generic
import System.Text
import System.Collections.ObjectModel

class C {
    var Value int32 = 1
}
class Animal { var Name string = "a" }
class Box {
    var Pet Animal?
    init(p Animal?) { Pet = p }
}
class Holder {
    var Callback () -> void = func() { }
}
func Check(h Holder) bool {
    h.Callback()
    return true
}
func Wipe(b Box) bool {
    b.Pet = nil
    return true
}
class G {
    var Clear () -> void = func() { }
    prop P int32 {
        get {
            Clear()
            return 1
        }
    }
}
func Clear(h Holder) int32 {
    h.Callback()
    return 1
}
func Get(h Holder) C? {
    h.Callback()
    return nil
}
func Run(flag bool) int32 {
    var x C? = C{}
    let h = Holder{}
    h.Callback = func() { x = nil }
    if x == nil { return 0 }
    if var n = Clear(h); flag { /* Only the condition affects the tested path. */ } else { return x.Value }
    return 2
}
Console.WriteLine(Run(false))`, "GS0158@47:101", "reject", "", "R18"}
            yield []object{"w41_5534_if_let_header_effect_is_not_restored_for_the_else_branch_R18", `import System
import System.Collections.Generic
import System.Text
import System.Collections.ObjectModel

class C {
    var Value int32 = 1
}
class Animal { var Name string = "a" }
class Box {
    var Pet Animal?
    init(p Animal?) { Pet = p }
}
class Holder {
    var Callback () -> void = func() { }
}
func Check(h Holder) bool {
    h.Callback()
    return true
}
func Wipe(b Box) bool {
    b.Pet = nil
    return true
}
class G {
    var Clear () -> void = func() { }
    prop P int32 {
        get {
            Clear()
            return 1
        }
    }
}
func Clear(h Holder) int32 {
    h.Callback()
    return 1
}
func Get(h Holder) C? {
    h.Callback()
    return nil
}
func Run(flag bool) int32 {
    var x C? = C{}
    let h = Holder{}
    h.Callback = func() { x = nil }
    if x == nil { return 0 }
    if let v = Get(h) {
        if Check(h) { /* Only the condition affects the tested path. */ } else { /* This path leaves the tested state unchanged. */ }
    } else {
        return x.Value
    }
    return 2
}
Console.WriteLine(Run(false))`, "GS0158@50:18", "reject", "", "R18"}
            yield []object{"w42_5534_if_let_guard_reads_aliases_at_each_test_R18", `import System
import System.Collections.Generic
import System.Text
import System.Collections.ObjectModel

class C {
    var Value int32 = 1
}
class Animal { var Name string = "a" }
class Box {
    var Pet Animal?
    init(p Animal?) { Pet = p }
}
class Holder {
    var Callback () -> void = func() { }
}
func Check(h Holder) bool {
    h.Callback()
    return true
}
func Wipe(b Box) bool {
    b.Pet = nil
    return true
}
class G {
    var Clear () -> void = func() { }
    prop P int32 {
        get {
            Clear()
            return 1
        }
    }
}
func Run(callback () -> string) int32 {
    var x string? = "abc"
    var action = callback
    let maybe C? = C{}
    let unused = func() { x = nil }
    if let v = maybe && (x is action()) && (action = func() string { return "" }) is {} a {
        return x.Length
    }
    return 2
}
Console.WriteLine(Run(() -> "abc"))`, "", "run", "3", "R18"}
            yield []object{"w43_5534_pattern_check_in_the_first_statement_knows_the_closures_R18", `import System
import System.Collections.Generic
import System.Text
import System.Collections.ObjectModel

class C {
    var Value int32 = 1
}
class Animal { var Name string = "a" }
class Box {
    var Pet Animal?
    init(p Animal?) { Pet = p }
}
class Holder {
    var Callback () -> void = func() { }
}
func Check(h Holder) bool {
    h.Callback()
    return true
}
func Wipe(b Box) bool {
    b.Pet = nil
    return true
}
class G {
    var Clear () -> void = func() { }
    prop P int32 {
        get {
            Clear()
            return 1
        }
    }
}
open class Pet { var Value int32 = 1 }
class Dog : Pet {
    prop P int32 {
        get {
            Console.Write("")
            return 1
        }
    }
}
func Run(p Pet?) int32 {
    if var x Pet? = p; x is Dog { P: 1 } {
        return x.Value
    }
    return 2
}
Console.WriteLine(Run(Dog{}))`, "", "run", "1", "R18"}
            yield []object{"w44_5534_alias_gained_earlier_in_an_and_chain_reaches_the_test_R18", `import System
import System.Collections.Generic
import System.Text
import System.Collections.ObjectModel

class C {
    var Value int32 = 1
}
class Animal { var Name string = "a" }
class Box {
    var Pet Animal?
    init(p Animal?) { Pet = p }
}
class Holder {
    var Callback () -> void = func() { }
}
func Check(h Holder) bool {
    h.Callback()
    return true
}
func Wipe(b Box) bool {
    b.Pet = nil
    return true
}
class G {
    var Clear () -> void = func() { }
    prop P int32 {
        get {
            Clear()
            return 1
        }
    }
}
func Run(callback () -> string) int32 {
    var x string? = "abc"
    var action = func() string { return "z" }
    let h = Holder{}
    h.Callback = func() { x = nil }
    if x == nil { return 0 }
    if Check(h) && (action = callback) is {} a && (x is action()) {
        return x.Length
    }
    return 2
}
Console.WriteLine(Run(() -> "abc"))`, "", "run", "2", "R18"}
            yield []object{"w45_5534_if_let_header_is_read_from_its_entry_aliases_R18", `import System
import System.Collections.Generic
import System.Text
import System.Collections.ObjectModel

class C {
    var Value int32 = 1
}
class Animal { var Name string = "a" }
class Box {
    var Pet Animal?
    init(p Animal?) { Pet = p }
}
class Holder {
    var Callback () -> void = func() { }
}
func Check(h Holder) bool {
    h.Callback()
    return true
}
func Wipe(b Box) bool {
    b.Pet = nil
    return true
}
class G {
    var Clear () -> void = func() { }
    prop P int32 {
        get {
            Clear()
            return 1
        }
    }
}
func Run(callback () -> bool) int32 {
    var x C? = C{}
    var action = callback
    let maybe C? = C{}
    let h = Holder{}
    h.Callback = func() { x = nil }
    if x == nil { return 0 }
    if let v = maybe && action() && ((action = callback) is {} a) if Check(h) { /* Only the condition affects the tested path. */ } else { /* This path leaves the tested state unchanged. */ } else { return x.Value }
    return 2
}
Console.WriteLine(Run(() -> true))`, "", "run", "2", "R18"}
            yield []object{"w46_5534_alias_gained_under_an_or_does_not_reach_the_test_R18", `import System
import System.Collections.Generic
import System.Text
import System.Collections.ObjectModel

class C {
    var Value int32 = 1
}
class Animal { var Name string = "a" }
class Box {
    var Pet Animal?
    init(p Animal?) { Pet = p }
}
class Holder {
    var Callback () -> void = func() { }
}
func Check(h Holder) bool {
    h.Callback()
    return true
}
func Wipe(b Box) bool {
    b.Pet = nil
    return true
}
class G {
    var Clear () -> void = func() { }
    prop P int32 {
        get {
            Clear()
            return 1
        }
    }
}
func Run(flag bool, callback () -> string) int32 {
    var x string? = "abc"
    var action = func() string {
        x = nil
        return "abc"
    }
    if x == nil { return 0 }
    if (flag || (action = callback) is {} a) && (x is action()) {
        return x.Length
    }
    return 2
}
Console.WriteLine(Run(true, () -> "abc"))`, "GS0158@42:18", "reject", "", "R18"}
            yield []object{"x01_5215_getter_in_condition_kills_the_member_path_R14", `class Animal {
    var Name string = "a"
    prop Tag string {
        get {
            return Name.ToUpperInvariant()
        }
    }
}
class Box {
    let Pet Animal?
    init(p Animal?) { Pet = p }
}
func Run(b Box) string {
    if b.Pet == nil { return "" }
    if b.Pet.Tag == "" { return "" }
    return b.Pet.Name
}
func Main() { Console.WriteLine(Run(Box(Animal()))) }`, "GS0158@16:18", "reject", "", "R14"}
            yield []object{"x02_5215_stable_read_in_condition_keeps_the_member_path_R14", `class Animal {
    var Name string = "a"
    let Tag string = "A"
}
class Box {
    let Pet Animal?
    init(p Animal?) { Pet = p }
}
func Run(b Box) string {
    if b.Pet == nil { return "" }
    if b.Pet.Tag == "" { return "" }
    return b.Pet.Name
}
func Main() { Console.WriteLine(Run(Box(Animal()))) }`, "", "run", "a", "R14"}
            yield []object{"a01_5629_switch_case_equals_removes_the_fact_in_its_body_R19", `import System
import System.Collections
import System.Collections.Generic
import System.Collections.ObjectModel

class C {
    var Value int32 = 1
    var Go bool = true
}
class E {
    var Clear () -> void = func() { }
    override func Equals(o object?) bool {
        Clear()
        return true
    }
    override func GetHashCode() int32 -> 1
}
func Run() int32 {
    let e = E{}
    let o object = e
    e.Clear = func() { g = nil }
    if g == nil { return 0 }
    switch o { case 1 { return g.Value } default { } }
    return 0
}
var g C? = C{}
Console.WriteLine(Run())`, "GS0158@23:34", "reject", "", "R19"}
            yield []object{"a02_5629_switch_expression_arm_equals_removes_the_fact_R19", `import System

class C {
    var Value int32 = 1
}
class E {
    var Clear () -> void = func() { }
    override func Equals(o object?) bool {
        Clear()
        return true
    }
    override func GetHashCode() int32 -> 1
}
func Run() int32 {
    let e = E{}
    let o object = e
    var x C? = C{}
    e.Clear = func() { x = nil }
    if x == nil { return 0 }
    return switch o {
        case 1: x.Value
        default: 2
    }
}
Console.WriteLine(Run())`, "GS0158@21:19", "reject", "", "R19"}
            yield []object{"a03_5629_default_before_a_case_sees_the_case_test_R19", `import System

class C {
    var Value int32 = 1
}
class E {
    var Clear () -> void = func() { }
    override func Equals(o object?) bool {
        Clear()
        return false
    }
    override func GetHashCode() int32 -> 1
}
func Run() int32 {
    let e = E{}
    let o object = e
    var x C? = C{}
    e.Clear = func() { x = nil }
    if x == nil { return 0 }
    switch o {
        default { return x.Value }
        case 1 { }
    }
    return 2
}
Console.WriteLine(Run())`, "GS0158@21:28", "reject", "", "R19"}
            yield []object{"a04_5629_earlier_case_test_reaches_a_later_case_body_R19", `import System

class C {
    var Value int32 = 1
}
class E {
    var Clear () -> void = func() { }
    override func Equals(o object?) bool {
        Clear()
        return true
    }
    override func GetHashCode() int32 -> 1
}
func Run() int32 {
    let e = E{}
    let o object = e
    var x C? = C{}
    e.Clear = func() { x = nil }
    if x == nil { return 0 }
    switch o {
        case 2 { }
        case 1 { return x.Value }
        default { }
    }
    return 2
}
Console.WriteLine(Run())`, "GS0158@22:27", "reject", "", "R19"}
            yield []object{"a05_5629_int_constant_case_on_int32_keeps_the_fact_R19", `import System

class C {
    var Value int32 = 1
}
class E {
    var Clear () -> void = func() { }
    override func Equals(o object?) bool {
        Clear()
        return true
    }
    override func GetHashCode() int32 -> 1
}
func Run() int32 {
    let e = E{}
    let o object = e
    let n int32 = 1
    var x C? = C{}
    e.Clear = func() { x = nil }
    if x == nil { return 0 }
    switch n {
        case 1 { return x.Value }
        default { }
    }
    return 2
}
Console.WriteLine(Run())`, "", "run", "1", "R19"}
            yield []object{"a06_5629_loop_continue_in_a_case_after_a_user_equals_R19", `import System
import System.Collections
import System.Collections.Generic
import System.Collections.ObjectModel

class C {
    var Value int32 = 1
    var Go bool = true
}
class E {
    var Clear () -> void = func() { }
    override func Equals(o object?) bool {
        Clear()
        return true
    }
    override func GetHashCode() int32 -> 1
}
func Run() int32 {
    let e = E{}
    let o object = e
    e.Clear = func() { g = nil }
    if g == nil { return 0 }
    var k = 0
    while true {
        k = k + g.Value
        if k > 3 { break }
        switch o { case 1 { continue } default { } }
        break
    }
    return k
}
var g C? = C{}
Console.WriteLine(Run())`, "GS0158@25:19", "reject", "", "R19"}
            yield []object{"a07_5629_loop_write_before_continue_in_a_case", `import System
import System.Collections
import System.Collections.Generic
import System.Collections.ObjectModel

class C {
    var Value int32 = 1
    var Go bool = true
}
class E {
    var Clear () -> void = func() { }
    override func Equals(o object?) bool {
        Clear()
        return true
    }
    override func GetHashCode() int32 -> 1
}
func Run() int32 {
    let e = E{}
    let o object = e
    e.Clear = func() { g = nil }
    if g == nil { return 0 }
    var k = 0
    while true {
        k = k + g.Value
        if k > 3 { break }
        switch k { case 1 { g = nil
            continue } default { } }
        break
    }
    return k
}
var g C? = C{}
Console.WriteLine(Run())`, "GS0158@25:19", "reject", "", ""}
            yield []object{"a08_5629_loop_write_before_continue_in_a_try", `import System
import System.Collections
import System.Collections.Generic
import System.Collections.ObjectModel

class C {
    var Value int32 = 1
    var Go bool = true
}
class E {
    var Clear () -> void = func() { }
    override func Equals(o object?) bool {
        Clear()
        return true
    }
    override func GetHashCode() int32 -> 1
}
func Run() int32 {
    let e = E{}
    let o object = e
    e.Clear = func() { g = nil }
    if g == nil { return 0 }
    var k = 0
    while true {
        k = k + g.Value
        if k > 3 { break }
        try {
            g = nil
            continue
        } catch (e Exception) { /* This handler leaves the tested state unchanged. */ }
        break
    }
    return k
}
var g C? = C{}
Console.WriteLine(Run())`, "GS0158@25:19", "reject", "", ""}
            yield []object{"a09_5629_loop_continue_in_an_int_case_keeps_the_fact_R19", `import System
import System.Collections
import System.Collections.Generic
import System.Collections.ObjectModel

class C {
    var Value int32 = 1
    var Go bool = true
}
class E {
    var Clear () -> void = func() { }
    override func Equals(o object?) bool {
        Clear()
        return true
    }
    override func GetHashCode() int32 -> 1
}
func Run() int32 {
    let e = E{}
    let o object = e
    e.Clear = func() { g = nil }
    if g == nil { return 0 }
    var k = 0
    while true {
        k = k + g.Value
        if k > 3 { break }
        switch k { case 1 { continue } default { } }
        break
    }
    return k
}
var g C? = C{}
Console.WriteLine(Run())`, "", "run", "2", "ADR-0213 W5 (#5549)"}
            yield []object{"a10_5629_switch_case_property_pattern_getter_removes_the_fact_R14", `import System

class C {
    var Value int32 = 1
}
class Dog {
    var Clear () -> void = func() { }
    prop P int32 {
        get {
            Clear()
            return 1
        }
    }
}
func Run() int32 {
    let d = Dog{}
    let o object = d
    var x C? = C{}
    d.Clear = func() { x = nil }
    if x == nil { return 0 }
    switch o {
        case Dog { P: 1 } { return x.Value }
        default { }
    }
    return 2
}
Console.WriteLine(Run())`, "GS0158@22:38", "reject", "", "R14"}
            yield []object{"a11_5629_case_body_call_is_not_part_of_the_test_R18", `import System

class Pet {
    var Value int32 = 1
}
class B {
    let Pet Pet? = Pet{}
}
func Run(n int32) int32 {
    let b = B{}
    if b.Pet == nil { return 0 }
    switch n {
        case 1 { Console.WriteLine(b.Pet.Value) }
        default { }
    }
    return 1
}
Console.WriteLine(Run(1))`, "", "run", "1|1", "R18"}
            yield []object{"a12_5629_arm_result_call_is_not_part_of_the_test_R18", `import System

class B {
    let Pet Pet? = Pet{}
}
class Pet {
    var Value int32 = 1
}
func Use(v int32) int32 -> v
func Run(n int32) int32 {
    let b = B{}
    if b.Pet == nil { return 0 }
    return switch n {
        case 1: Use(b.Pet.Value)
        default: 0
    }
}
Console.WriteLine(Run(1))`, "", "run", "1", "R18"}
            yield []object{"a13_5629_tests_after_a_default_do_not_reach_earlier_cases_R19", `import System

class C {
    var Value int32 = 1
}
class E {
    var Clear () -> void = func() { }
    override func Equals(o object?) bool {
        Clear()
        return true
    }
    override func GetHashCode() int32 -> 1
}
func Run(o object?) int32 {
    let e = E{}
    var x C? = C{}
    e.Clear = func() { x = nil }
    if x == nil { return 0 }
    switch o {
        default { }
        case nil { return x.Value }
        case 1 { }
    }
    return 2
}
Console.WriteLine(Run(nil))`, "", "run", "1", "R19"}
            yield []object{"a14_5629_tests_after_a_default_do_not_reach_earlier_arms_R19", `import System

class C {
    var Value int32 = 1
}
class E {
    var Clear () -> void = func() { }
    override func Equals(o object?) bool {
        Clear()
        return true
    }
    override func GetHashCode() int32 -> 1
}
func Run(o object?) int32 {
    let e = E{}
    var x C? = C{}
    e.Clear = func() { x = nil }
    if x == nil { return 0 }
    return switch o {
        default: 2
        case nil: x.Value
        case 1: 3
    }
}
Console.WriteLine(Run(nil))`, "", "run", "1", "R19"}
            yield []object{"a15_5629_continue_in_do_while_false_is_no_back_edge", `import System

func Run(s string?, k int32) int32 {
    var t = s
    if t == nil { return 0 }
    do {
        Console.WriteLine(t.Length)
        switch k {
            case 1 {
                t = nil
                continue
            }
            default { }
        }
    } while false
    return 1
}
Console.WriteLine(Run("a", 1))`, "", "run", "1|1", ""}
            yield []object{"a16_5629_case_value_after_a_default_sees_the_tests_before_it_R19", `import System

class C {
    var Value int32 = 1
}
class E {
    var Clear () -> void = func() { }
    override func Equals(o object?) bool {
        Clear()
        return false
    }
    override func GetHashCode() int32 -> 1
}
func Run() int32 {
    let e = E{}
    let o object = e
    var x C? = C{}
    e.Clear = func() { x = nil }
    if x == nil { return 0 }
    switch o {
        default { }
        case 1 { }
        case x.Value { return 3 }
    }
    return 2
}
Console.WriteLine(Run())`, "GS0158@23:16", "reject", "", "R19"}
            yield []object{"a17_5629_arm_value_after_a_default_sees_the_tests_before_it_R19", `import System

class C {
    var Value int32 = 1
}
class E {
    var Clear () -> void = func() { }
    override func Equals(o object?) bool {
        Clear()
        return false
    }
    override func GetHashCode() int32 -> 1
}
func Run() int32 {
    let e = E{}
    let o object = e
    var x C? = C{}
    e.Clear = func() { x = nil }
    if x == nil { return 0 }
    return switch o {
        default: 2
        case 1: 3
        case x.Value: 4
    }
}
Console.WriteLine(Run())`, "GS0158@23:16", "reject", "", "R19"}
            yield []object{"a18_5629_default_fallthrough_carries_the_later_tests_R19", `import System

class C {
    var Value int32 = 1
}
class E {
    var Clear () -> void = func() { }
    override func Equals(o object?) bool {
        Clear()
        return false
    }
    override func GetHashCode() int32 -> 1
}
func Run() int32 {
    let e = E{}
    let o object = e
    var x C? = C{}
    e.Clear = func() { x = nil }
    if x == nil { return 0 }
    switch o {
        default { fallthrough }
        case nil { return x.Value }
        case 1 { }
    }
    return 2
}
Console.WriteLine(Run())`, "GS0158@22:29", "reject", "", "R19"}
            yield []object{"a19_5629_guard_effects_reach_a_later_case_value_R18", `import System

class C {
    var Value int32 = 1
}
func Run(k int32) int32 {
    var x C? = C{}
    let clear = func() bool {
        x = nil
        return false
    }
    if x == nil { return 0 }
    switch k {
        default { }
        case 1 when clear() { }
        case x.Value { return 3 }
    }
    return 2
}
Console.WriteLine(Run(1))`, "GS0158@16:16", "reject", "", "R18"}
            yield []object{"a20_5629_guard_effects_reach_a_later_arm_value_R18", `import System

class C {
    var Value int32 = 1
}
func Run(k int32) int32 {
    var x C? = C{}
    let clear = func() bool {
        x = nil
        return false
    }
    if x == nil { return 0 }
    return switch k {
        default: 2
        case 1 when clear(): 4
        case x.Value: 3
    }
}
Console.WriteLine(Run(1))`, "GS0158@16:16", "reject", "", "R18"}
            yield []object{"a21_5629_case_test_that_clears_the_discriminant_narrows_nothing_R18", `import System

open class Pet {
    var Value int32 = 1
}
class Dog : Pet {
    var Clear () -> void = func() { }
    prop P int32 {
        get {
            Clear()
            return 1
        }
    }
}
func Run() int32 {
    let d = Dog{}
    var x Pet? = d
    d.Clear = func() { x = nil }
    switch x {
        case Dog { P: 1 } { return x.Value }
        default { }
    }
    return 2
}
Console.WriteLine(Run())`, "GS0158@20:38", "reject", "", "R18"}
            yield []object{"a22_5629_statements_after_a_hidden_continue_are_not_on_the_back_edge", `import System

func Run(s string?, start int32) int32 {
    var t = s
    if t == nil { return 0 }
    var k = start
    while true {
        Console.WriteLine(t.Length)
        k++
        switch k {
            case 1 { continue }
            default { }
        }
        t = nil
        break
    }
    return 1
}
Console.WriteLine(Run("a", 0))`, "GS0158@8:29", "reject", "", "ADR-0213 R7 (a) (L1)"}
            yield []object{"a23_5629_continue_under_a_false_guard_is_no_back_edge", `import System

func Run(s string?, k int32) int32 {
    var t = s
    if t == nil { return 0 }
    while true {
        let n = t.Length
        Console.WriteLine(n)
        switch k {
            case 1 when false {
                t = nil
                continue
            }
            default { }
        }
        break
    }
    return 1
}
Console.WriteLine(Run("a", 1))`, "GS0158@7:19", "reject", "", "ADR-0213 R7 (a) (L1): the walker counts a write under a literal false guard"}
            yield []object{"a24_5629_guard_effects_reach_the_pattern_proof_of_the_case_body_R18", `import System

func Run(o object) int32 {
    var x string? = "ab"
    let clear = func() bool {
        x = nil
        return true
    }
    switch x {
        case string when clear() { return x.Length }
        default { }
    }
    return 0
}
Console.WriteLine(Run(1))`, "GS0158@10:45", "reject", "", "R18"}
            yield []object{"a25_5629_guard_effects_reach_the_pattern_proof_of_the_arm_result_R18", `import System

func Run(o object) int32 {
    var x string? = "ab"
    let clear = func() bool {
        x = nil
        return true
    }
    return switch x {
        case string when clear(): x.Length
        default: 0
    }
}
Console.WriteLine(Run(1))`, "GS0158@10:37", "reject", "", "R18"}
            yield []object{"a26_5629_continue_in_a_guard_block_reaches_the_back_edge", `import System

func Run(s string?, k int32, again bool) int32 {
    var t = s
    if t == nil { return 0 }
    var n = 0
    while n < 3 {
        n++
        Console.WriteLine(t.Length)
        switch k {
            case 1 when ({
                t = nil
                if again { continue }
                false
            }) { }
            default { }
        }
        break
    }
    return n
}
Console.WriteLine(Run("a", 1, true))`, "GS0158@9:29", "reject", "", ""}
            yield []object{"a27_5629_earlier_guard_effects_make_a_later_case_proof_stale_R18", `import System

func Run() int32 {
    var x object? = "ab"
    let clear = func() bool {
        x = nil
        return false
    }
    switch x {
        case _ when clear() { return 0 }
        case string { return x.Length }
        default { return 0 }
    }
}
Console.WriteLine(Run())`, "GS0158@11:32", "reject", "", "R18"}
            yield []object{"a28_5629_earlier_guard_effects_make_a_later_arm_proof_stale_R18", `import System

func Run() int32 {
    var x object? = "ab"
    let clear = func() bool {
        x = nil
        return false
    }
    return switch x {
        case _ when clear(): 0
        case string: x.Length
        default: 0
    }
}
Console.WriteLine(Run())`, "GS0158@11:24", "reject", "", "R18"}
            yield []object{"a29_5629_alias_replaced_in_a_guard_is_not_external_for_later_cases", `import System

func Run(action () -> bool, k int32) int32 {
    var a = action
    var x string? = "ab"
    if x == nil { return 0 }
    switch k {
        case 1 when ({
            a = func() bool {
                x = nil
                return false
            }
            false
        }) { }
        case 1 when a() { }
        case 1 { return x.Length }
        default { }
    }
    return 0
}
Console.WriteLine(Run(func() bool { return false }, 1))`, "GS0158@16:27", "reject", "", ""}
            yield []object{"a30_5629_alias_replaced_in_a_guard_is_not_external_for_later_arms", `import System

func Run(action () -> bool, k int32) int32 {
    var a = action
    var x string? = "ab"
    if x == nil { return 0 }
    return switch k {
        case 1 when ({
            a = func() bool {
                x = nil
                return false
            }
            false
        }): 0
        case 1 when a(): 0
        case 1: x.Length
        default: 0
    }
}
Console.WriteLine(Run(func() bool { return false }, 1))`, "GS0158@16:19", "reject", "", ""}
            yield []object{"a31_5629_alias_replaced_in_a_pattern_is_not_external_for_later_cases", `import System

func Run(action () -> bool, k int32) int32 {
    var a = action
    var x string? = "ab"
    if x == nil { return 0 }
    let clear = func() bool {
        x = nil
        return false
    }
    switch k {
        case 0 + ({
            a = clear
            2
        }) { }
        case 1 {
            a()
            return x.Length
        }
        default { }
    }
    return 0
}
Console.WriteLine(Run(func() bool { return false }, 1))`, "GS0158@18:22", "reject", "", ""}
            yield []object{"a32_5629_an_arm_that_leaves_the_loop_adds_nothing_to_a_hidden_back_edge", `import System

func Run(s string?, start int32) int32 {
    var t = s
    if t == nil { return 0 }
    var k = start
    while true {
        Console.WriteLine(t.Length)
        k++
        switch k {
            case 1 { continue }
            default {
                t = nil
            }
        }
        break
    }
    return 1
}
Console.WriteLine(Run("a", 0))`, "GS0158@8:29", "reject", "", "ADR-0213 R7 (a) (L1)"}
            yield []object{"a33_5629_an_arm_that_falls_through_to_a_hidden_continue_is_on_the_back_edge", `import System

func Run(s string?, start int32) int32 {
    var t = s
    if t == nil { return 0 }
    var k = start
    while true {
        Console.WriteLine(t.Length)
        k++
        switch k {
            case 1 {
                t = nil
                fallthrough
            }
            case 2 { continue }
            default { }
        }
        break
    }
    return 1
}
Console.WriteLine(Run("a", 0))`, "GS0158@8:29", "reject", "", ""}
            yield []object{
                "a34_5629_a_later_guard_block_before_a_default_does_not_reach_an_earlier_case",
                `import System

func Run(s string?, k int32) int32 {
    var t = s
    if t == nil { return 0 }
    switch k {
        default { }
        case 0 { return t.Length }
        case 1 when ({
            t = nil
            false
        }) { }
    }
    return 0
}
Console.WriteLine(Run("ab", 0))`,
                "",
                "run",
                "2",
                ""
            }
            yield []object{"a35_5629_a_later_guard_block_before_a_default_does_not_reach_an_earlier_arm", `import System

func Run(s string?, k int32) int32 {
    var t = s
    if t == nil { return 0 }
    return switch k {
        default: 0
        case 0: t.Length
        case 1 when ({
            t = nil
            false
        }): 0
    }
}
Console.WriteLine(Run("ab", 0))`, "", "run", "2", ""}
            yield []object{"a36_5629_a_guard_block_before_a_default_reaches_the_cases_after_it", `import System

func Run(s string?, k int32) int32 {
    var t = s
    if t == nil { return 0 }
    switch k {
        default { }
        case 1 when ({
            t = nil
            false
        }) { }
        case 1 { return t.Length }
    }
    return 0
}
Console.WriteLine(Run("ab", 1))`, "GS0158@12:27", "reject", "", ""}
            yield []object{"b01_5317_loop_constant_pattern_equals_removes_a_nullable_value_fact_R19", `import System
class E {
    override func Equals(o object?) bool {
        n = nil
        return true
    }
    override func GetHashCode() int32 -> 1
}
func Run(o object) int32 {
    if n == nil { return 0 }
    var k = 0
    while n > 0 {
        k++
        if o is 1 { /* Only the condition affects the tested path. */ }
        if k > 3 { break }
    }
    return k
}
var n int32? = 1
Console.WriteLine(Run(E{}))`, "", "run", "1", "R19"}
            yield []object{"b02_5317_loop_switch_case_equals_removes_a_nullable_value_fact_R19", `import System
class E {
    override func Equals(o object?) bool {
        n = nil
        return true
    }
    override func GetHashCode() int32 -> 1
}
func Run(o object) int32 {
    if n == nil { return 0 }
    var k = 0
    while n > 0 {
        k++
        switch o { case 1 { } default { } }
        if k > 3 { break }
    }
    return k
}
var n int32? = 1
Console.WriteLine(Run(E{}))`, "", "run", "1", "R19"}
            yield []object{
                "b03_5317_loop_named_constant_pattern_equals_removes_a_nullable_value_fact_R19",
                `import System
class E {
    override func Equals(o object?) bool {
        n = nil
        return true
    }
    override func GetHashCode() int32 -> 1
}
func Run(o object) int32 {
    if n == nil { return 0 }
    var k = 0
    while n > 0 {
        k++
        if o is One { /* Only the condition affects the tested path. */ }
        if k > 3 { break }
    }
    return k
}
const One int32 = 1
var n int32? = 1
Console.WriteLine(Run(E{}))`,
                "",
                "run",
                "1",
                "R19"
            }
            yield []object{"b04_5317_loop_switch_case_on_a_pattern_variable_calls_equals_R19", `import System
class One { }
class E {
    override func Equals(o object?) bool {
        n = nil
        return true
    }
    override func GetHashCode() int32 -> 1
}
func Run(o object, p object) int32 {
    if n == nil { return 0 }
    var k = 0
    while n > 0 {
        k++
        if p is int32 One {
            switch o { case One { } default { } }
        }
        if k > 3 { break }
    }
    return k
}
var n int32? = 1
Console.WriteLine(Run(E{}, 1))`, "", "run", "1", "R19"}
            yield []object{"b05_5317_loop_switch_case_on_an_entry_scope_local_calls_equals_R19", `import System
class One { }
class E {
    override func Equals(o object?) bool {
        n = nil
        return true
    }
    override func GetHashCode() int32 -> 1
}
func Run(o object) int32 {
    if n == nil { return 0 }
    let One = 1
    var k = 0
    while n > 0 {
        k++
        switch o { case One { } default { } }
        if k > 3 { break }
    }
    return k
}
var n int32? = 1
Console.WriteLine(Run(E{}))`, "", "run", "1", "R19"}
            yield []object{
                "b06_5317_nested_loop_switch_case_on_an_enclosing_pattern_variable_calls_equals_R19",
                `import System
class One { }
class E {
    override func Equals(o object?) bool {
        n = nil
        return true
    }
    override func GetHashCode() int32 -> 1
}
func Run(o object, p object) int32 {
    if n == nil { return 0 }
    var k = 0
    while n > 0 {
        k++
        if p is int32 One {
            while true {
                switch o { case One { } default { } }
                break
            }
        }
        if k > 3 { break }
    }
    return k
}
var n int32? = 1
Console.WriteLine(Run(E{}, 1))`,
                "",
                "run",
                "1",
                "R19"
            }
            yield []object{"b07_5317_loop_continue_in_an_int_case_keeps_a_global_fact_R19", `import System

class C { }
class E {
    var Clear () -> void = func() { }
    override func Equals(o object?) bool {
        Clear()
        return false
    }
    override func GetHashCode() int32 -> 1
}
func Run(o object, k int32) C {
    if g == nil { return C() }
    for i in []int32{1, 2} {
        switch k { case 1 { continue } default { } }
        return g
    }
    return C()
}
let e = E{}
var g C? = C()
e.Clear = func() { g = nil }
Console.WriteLine(Run(e, 2) != nil)`, "", "run", "True", "R19"}
            yield []object{"y01_5593_constant_pattern_on_object_calls_a_user_equals_in_a_condition_R19", `import System

class C {
    var Value int32 = 1
}
class E {
    var Clear () -> void = func() { }
    override func Equals(o object?) bool {
        Clear()
        return true
    }
    override func GetHashCode() int32 -> 1
}
class Holder {
    var Callback () -> void = func() { }
}
func Check(h Holder) bool {
    h.Callback()
    return true
}
func Run() int32 {
    let e = E{}
    var x object? = e
    let h = Holder{}
    e.Clear = func() { x = nil }
    if x == nil { return 0 }
    if Check(h) && x is 1 {
        return x.GetHashCode()
    }
    return 2
}
Console.WriteLine(Run())`, "GS0159@28:18", "reject", "", "R19"}
            yield []object{"y02_5593_list_pattern_calls_an_imported_count_that_runs_user_code_R19", `import System
import System.Collections
import System.Collections.Generic
import System.Collections.ObjectModel

class C {
    var Value int32 = 1
}
class L : IList[int32] {
    var Wipe () -> void = func() { }
    prop Count int32 {
        get {
            Wipe()
            return 1
        }
    }
    prop IsReadOnly bool -> true
    prop this[i int32] int32 {
        get { return 1 }
        set { }
    }
    func IndexOf(item int32) int32 -> 0
    func Insert(index int32, item int32) { }
    func RemoveAt(index int32) { }
    func Add(item int32) { }
    func Clear() { }
    func Contains(item int32) bool -> true
    func CopyTo(array []int32, index int32) { }
    func Remove(item int32) bool -> false
    func GetEnumerator() IEnumerator[int32] -> List[int32]{1}.GetEnumerator()
    func (IEnumerable) GetEnumerator() IEnumerator -> GetEnumerator()
}
func Run() int32 {
    let l = L{}
    let items = ReadOnlyCollection[int32](l)
    var x C? = C{}
    l.Wipe = func() { x = nil }
    if x == nil { return 0 }
    if items is [1] {
        return x.Value
    }
    return 2
}
Console.WriteLine(Run())`, "GS0158@40:18", "reject", "", "R19"}
            yield []object{"y03_5593_constant_pattern_on_object_in_a_statement_kills_R19", `import System

class C {
    var Value int32 = 1
}
class E {
    var Clear () -> void = func() { }
    override func Equals(o object?) bool {
        Clear()
        return true
    }
    override func GetHashCode() int32 -> 1
}
func Run() int32 {
    let e = E{}
    let o object = e
    var x C? = C{}
    e.Clear = func() { x = nil }
    if x == nil { return 0 }
    let matched = o is 1
    return x.Value
}
Console.WriteLine(Run())`, "GS0158@21:14", "reject", "", "R19"}
            yield []object{
                "y04_5593_constant_pattern_whose_equals_removes_the_value_narrows_nothing_R19",
                `import System

class C {
    var Value int32 = 1
}
class E {
    var Clear () -> void = func() { }
    override func Equals(o object?) bool {
        Clear()
        return true
    }
    override func GetHashCode() int32 -> 1
}
func Run() int32 {
    let e = E{}
    var x object? = e
    e.Clear = func() { x = nil }
    if x is 1 {
        return x.GetHashCode()
    }
    return 2
}
Console.WriteLine(Run())`,
                "GS0159@19:18",
                "reject",
                "",
                "R19"
            }
            yield []object{"y05_5593_list_pattern_in_a_statement_kills_R19", `import System
import System.Collections
import System.Collections.Generic
import System.Collections.ObjectModel

class C {
    var Value int32 = 1
}
class L : IList[int32] {
    var Wipe () -> void = func() { }
    prop Count int32 {
        get {
            Wipe()
            return 1
        }
    }
    prop IsReadOnly bool -> true
    prop this[i int32] int32 {
        get { return 1 }
        set { }
    }
    func IndexOf(item int32) int32 -> 0
    func Insert(index int32, item int32) { }
    func RemoveAt(index int32) { }
    func Add(item int32) { }
    func Clear() { }
    func Contains(item int32) bool -> true
    func CopyTo(array []int32, index int32) { }
    func Remove(item int32) bool -> false
    func GetEnumerator() IEnumerator[int32] -> List[int32]{1}.GetEnumerator()
    func (IEnumerable) GetEnumerator() IEnumerator -> GetEnumerator()
}
func Run() int32 {
    let l = L{}
    let items = ReadOnlyCollection[int32](l)
    var x C? = C{}
    l.Wipe = func() { x = nil }
    if x == nil { return 0 }
    let matched = items is [1]
    return x.Value
}
Console.WriteLine(Run())`, "GS0158@40:14", "reject", "", "R19"}
            yield []object{"y06_5593_list_pattern_getter_kills_the_member_path_R19", `import System
import System.Collections
import System.Collections.Generic
import System.Collections.ObjectModel

class C {
    var Value int32 = 1
}
class L : IList[int32] {
    var Wipe () -> void = func() { }
    prop Count int32 {
        get {
            Wipe()
            return 1
        }
    }
    prop IsReadOnly bool -> true
    prop this[i int32] int32 {
        get { return 1 }
        set { }
    }
    func IndexOf(item int32) int32 -> 0
    func Insert(index int32, item int32) { }
    func RemoveAt(index int32) { }
    func Add(item int32) { }
    func Clear() { }
    func Contains(item int32) bool -> true
    func CopyTo(array []int32, index int32) { }
    func Remove(item int32) bool -> false
    func GetEnumerator() IEnumerator[int32] -> List[int32]{1}.GetEnumerator()
    func (IEnumerable) GetEnumerator() IEnumerator -> GetEnumerator()
}
class Animal { var Name string = "a" }
class Crate {
    let Pet Animal?
    init(p Animal?) { Pet = p }
}
func Run(b Crate) string {
    let items = ReadOnlyCollection[int32](L{})
    if b.Pet == nil { return "" }
    if items is [1] {
        return b.Pet.Name
    }
    return "none"
}
Console.WriteLine(Run(Crate(Animal())))`, "GS0158@42:22", "reject", "", "R19"}
            yield []object{"y07_5593_constant_pattern_on_a_primitive_keeps_the_fact_R19", `import System

class C {
    var Value int32 = 1
}
class E {
    var Clear () -> void = func() { }
    override func Equals(o object?) bool {
        Clear()
        return true
    }
    override func GetHashCode() int32 -> 1
}
func Run(n int32) int32 {
    let e = E{}
    var x C? = C{}
    e.Clear = func() { x = nil }
    if x == nil { return 0 }
    if n is 1 {
        return x.Value
    }
    return 2
}
Console.WriteLine(Run(1))`, "", "run", "1", "R19"}
            yield []object{"y08_5593_constant_pattern_on_a_string_keeps_the_fact_R19", `import System

class C {
    var Value int32 = 1
}
class E {
    var Clear () -> void = func() { }
    override func Equals(o object?) bool {
        Clear()
        return true
    }
    override func GetHashCode() int32 -> 1
}
func Run(s string) int32 {
    let e = E{}
    var x C? = C{}
    e.Clear = func() { x = nil }
    if x == nil { return 0 }
    if s is "a" {
        return x.Value
    }
    return 2
}
Console.WriteLine(Run("a"))`, "", "run", "1", "R19"}
            yield []object{"y09_5593_constant_pattern_on_a_nullable_primitive_keeps_the_fact_R19", `import System

class C {
    var Value int32 = 1
}
class E {
    var Clear () -> void = func() { }
    override func Equals(o object?) bool {
        Clear()
        return true
    }
    override func GetHashCode() int32 -> 1
}
func Run(n int32?) int32 {
    let e = E{}
    var x C? = C{}
    e.Clear = func() { x = nil }
    if x == nil { return 0 }
    if n is 1 {
        return x.Value
    }
    return 2
}
Console.WriteLine(Run(1))`, "", "run", "1", "R19"}
            yield []object{"y10_5593_nil_pattern_on_object_keeps_the_fact_R19", `import System

class C {
    var Value int32 = 1
}
class E {
    var Clear () -> void = func() { }
    override func Equals(o object?) bool {
        Clear()
        return true
    }
    override func GetHashCode() int32 -> 1
}
func Run() int32 {
    let e = E{}
    let o object = e
    var x C? = C{}
    e.Clear = func() { x = nil }
    if x == nil { return 0 }
    if o is not nil {
        return x.Value
    }
    return 2
}
Console.WriteLine(Run())`, "", "run", "1", "R19"}
            yield []object{"y11_5593_list_pattern_on_a_list_keeps_the_fact_R19", `import System
import System.Collections.Generic

class C {
    var Value int32 = 1
}
func Run() int32 {
    let items = List[int32]{1}
    var x C? = C{}
    let clear = func() { x = nil }
    if x == nil { return 0 }
    if items is [1] {
        return x.Value
    }
    clear()
    return 2
}
Console.WriteLine(Run())`, "", "run", "1", "R19"}
            yield []object{"y12_5593_list_pattern_on_an_array_keeps_the_fact_R19", `import System

class C {
    var Value int32 = 1
}
func Run() int32 {
    let items = []int32{1}
    var x C? = C{}
    let clear = func() { x = nil }
    if x == nil { return 0 }
    if items is [1] {
        return x.Value
    }
    clear()
    return 2
}
Console.WriteLine(Run())`, "", "run", "1", "R19"}
            yield []object{"y13_5593_float_constant_on_object_keeps_the_fact_R19", `import System

class C {
    var Value int32 = 1
}
class E {
    var Clear () -> void = func() { }
    override func Equals(o object?) bool {
        Clear()
        return true
    }
    override func GetHashCode() int32 -> 1
}
func Run() int32 {
    let e = E{}
    let o object = e
    var x C? = C{}
    e.Clear = func() { x = nil }
    if x == nil { return 0 }
    if o is 1.5 {
        return 3
    }
    return x.Value
}
Console.WriteLine(Run())`, "", "run", "1", "R19"}
            yield []object{"y14_5593_switch_constant_arm_on_object_kills_R19", `import System

class C {
    var Value int32 = 1
}
class E {
    var Clear () -> void = func() { }
    override func Equals(o object?) bool {
        Clear()
        return true
    }
    override func GetHashCode() int32 -> 1
}
func Run() int32 {
    let e = E{}
    let o object = e
    var x C? = C{}
    e.Clear = func() { x = nil }
    if x == nil { return 0 }
    switch o {
        case 1 { }
        default { }
    }
    return x.Value
}
Console.WriteLine(Run())`, "GS0158@24:14", "reject", "", "R19"}
            yield []object{"y15_5593_constant_pattern_keeps_a_by_reference_fact_like_a_plain_call_R19", `import System

class C {
    var Value int32 = 1
}
class E {
    var Clear () -> void = func() { }
    override func Equals(o object?) bool {
        Clear()
        return true
    }
    override func GetHashCode() int32 -> 1
}
func Run(ref s string?, o object) int32 {
    if s == nil { return 0 }
    let matched = o is 1
    return s.Length
}
var text string? = "abc"
Console.WriteLine(Run(ref text, E{}))`, "", "run", "3", "R19"}
            yield []object{"y16_5593_nil_pattern_on_a_nullable_object_keeps_the_fact_R19", `import System

class C {
    var Value int32 = 1
}
class E {
    var Clear () -> void = func() { }
    override func Equals(o object?) bool {
        Clear()
        return true
    }
    override func GetHashCode() int32 -> 1
}
func Run(o object?) int32 {
    let e = E{}
    var x C? = C{}
    e.Clear = func() { x = nil }
    if x == nil { return 0 }
    if o is not nil {
        return x.Value
    }
    return 2
}
Console.WriteLine(Run(E{}))`, "", "run", "1", "R19"}
            yield []object{"y17_5593_nil_pattern_on_a_nullable_value_keeps_the_fact_R19", `import System

class C {
    var Value int32 = 1
}
class E {
    var Clear () -> void = func() { }
    override func Equals(o object?) bool {
        Clear()
        return true
    }
    override func GetHashCode() int32 -> 1
}
func Run(t DateTime?) int32 {
    let e = E{}
    var x C? = C{}
    e.Clear = func() { x = nil }
    if x == nil { return 0 }
    if t is not nil {
        return x.Value
    }
    return 2
}
Console.WriteLine(Run(DateTime.Now))`, "", "run", "1", "R19"}
            yield []object{"y18_5593_empty_list_pattern_reads_no_element_R19", `import System
import System.Collections.Generic

class C {
    var Value int32 = 1
}
func Run() int32 {
    let d = Dictionary[int32, int32]()
    d[0] = 1
    var x C? = C{}
    let clear = func() { x = nil }
    if x == nil { return 0 }
    if d is [] {
        return x.Value
    }
    clear()
    return 2
}
Console.WriteLine(Run())`, "", "run", "2", "R19"}
            yield []object{"y19_5593_slice_only_list_pattern_reads_no_element_R19", `import System
import System.Collections.Generic

class C {
    var Value int32 = 1
}
func Run() int32 {
    let d = Dictionary[int32, int32]()
    d[0] = 1
    var x C? = C{}
    let clear = func() { x = nil }
    if x == nil { return 0 }
    if d is [..] {
        return x.Value
    }
    clear()
    return 2
}
Console.WriteLine(Run())`, "", "run", "1", "R19"}
            yield []object{"y20_5593_discard_element_reads_no_element_R19", `import System
import System.Collections.Generic

class C {
    var Value int32 = 1
}
func Run() int32 {
    let d = Dictionary[int32, int32]()
    d[0] = 1
    var x C? = C{}
    let clear = func() { x = nil }
    if x == nil { return 0 }
    if d is [_] {
        return x.Value
    }
    clear()
    return 2
}
Console.WriteLine(Run())`, "", "run", "1", "R19"}
            yield []object{"y21_5593_list_pattern_element_reads_an_unlisted_indexer_R19", `import System
import System.Collections.Generic

class C {
    var Value int32 = 1
}
func Run() int32 {
    let d = Dictionary[int32, int32]()
    d[0] = 1
    var x C? = C{}
    let clear = func() { x = nil }
    if x == nil { return 0 }
    if d is [1] {
        return x.Value
    }
    clear()
    return 2
}
Console.WriteLine(Run())`, "GS0158@14:18", "reject", "", "R19"}
            yield []object{"y22_5593_composite_discard_element_reads_no_element_R19", `import System
import System.Collections.Generic

class C {
    var Value int32 = 1
}
func Run() int32 {
    let d = Dictionary[int32, int32]()
    d[0] = 1
    var x C? = C{}
    let clear = func() { x = nil }
    if x == nil { return 0 }
    if d is [_ and _] {
        return x.Value
    }
    clear()
    return 2
}
Console.WriteLine(Run())`, "", "run", "1", "R19"}
            yield []object{"y23_5593_reference_default_pattern_on_a_nullable_object_keeps_the_fact_R19", `import System

class C {
    var Value int32 = 1
}
class E {
    var Clear () -> void = func() { }
    override func Equals(o object?) bool {
        Clear()
        return true
    }
    override func GetHashCode() int32 -> 1
}
func Run(o object?) int32 {
    let e = E{}
    var x C? = C{}
    e.Clear = func() { x = nil }
    if x == nil { return 0 }
    if o is not default(object) {
        return x.Value
    }
    return 2
}
Console.WriteLine(Run(E{}))`, "", "run", "1", "R19"}
            yield []object{"y24_5593_default_of_a_type_parameter_is_not_null_R19", `import System

class C {
    var Value int32 = 1
}
class E {
    var Clear () -> void = func() { }
    override func Equals(o object?) bool {
        Clear()
        return true
    }
    override func GetHashCode() int32 -> 1
}
func Run[T](e E) int32 {
    var x C? = C{}
    e.Clear = func() { x = nil }
    let o object? = e
    if x == nil { return 0 }
    if o is default(T) {
        return x.Value
    }
    return 2
}
Console.WriteLine(Run[int32](E{}))`, "GS0158@20:18", "reject", "", "R19"}
            yield []object{"y25_5593_empty_property_pattern_on_a_value_element_reads_no_element_R19", `import System
import System.Collections.Generic

class C {
    var Value int32 = 1
}
func Run() int32 {
    let d = Dictionary[int32, int32]()
    d[0] = 1
    var x C? = C{}
    let clear = func() { x = nil }
    if x == nil { return 0 }
    if d is [{}] {
        return x.Value
    }
    clear()
    return 2
}
Console.WriteLine(Run())`, "", "run", "1", "R19"}
            yield []object{"y26_5593_default_of_a_source_class_is_null_R19", `import System

class C {
    var Value int32 = 1
}
class E {
    var Clear () -> void = func() { }
    override func Equals(o object?) bool {
        Clear()
        return true
    }
    override func GetHashCode() int32 -> 1
}
class Box {
    var Id int32 = 0
}
struct Pair {
    var A int32
}
func Run(o object?) int32 {
    let e = E{}
    var x C? = C{}
    e.Clear = func() { x = nil }
    if x == nil { return 0 }
    if o is not default(Box) {
        return x.Value
    }
    return 2
}
Console.WriteLine(Run(E{}))`, "", "run", "1", "R19"}
            yield []object{"y27_5593_default_of_an_enum_constrained_type_parameter_is_not_null_R19", `import System

class C {
    var Value int32 = 1
}
class E {
    var Clear () -> void = func() { }
    override func Equals(o object?) bool {
        Clear()
        return true
    }
    override func GetHashCode() int32 -> 1
}
func Run[T Enum struct](e E) int32 {
    var x C? = C{}
    e.Clear = func() { x = nil }
    let o object? = e
    if x == nil { return 0 }
    if o is default(T) {
        return x.Value
    }
    return 2
}
Console.WriteLine(Run[DayOfWeek](E{}))`, "GS0158@20:18", "reject", "", "R19"}
            yield []object{"y28_5593_default_of_a_class_constrained_type_parameter_is_null_R19", `import System

class C {
    var Value int32 = 1
}
class E {
    var Clear () -> void = func() { }
    override func Equals(o object?) bool {
        Clear()
        return true
    }
    override func GetHashCode() int32 -> 1
}
func Run[T class](e E) int32 {
    var x C? = C{}
    e.Clear = func() { x = nil }
    let o object? = e
    if x == nil { return 0 }
    if o is not default(T) {
        return x.Value
    }
    return 2
}
Console.WriteLine(Run[string](E{}))`, "", "run", "1", "R19"}
            yield []object{"z01_5599_open_auto_property_in_a_loop_can_run_an_override_R14", `import System
class Box {
    shared {
        var G string? = "x"
    }
}
open class Base {
    open prop Auto int32 { get; set; }
}
class Derived : Base {
    override prop Auto int32 {
        get {
            Box.G = nil
            return 1
        }
        set { }
    }
}
func Run(ref text string?, b Base) int32 {
    if text == nil { return 0 }
    var n = 0
    while text.Length > 0 && n < 3 {
        n++
        n = n + b.Auto * 0
    }
    return n
}
func Main() { Console.WriteLine(Run(ref Box.G, Derived())) }`, "GS0158@22:16", "reject", "", "R14"}
            yield []object{"z02_5599_open_auto_property_read_removes_a_by_reference_fact_R14", `import System
class Box {
    shared {
        var G string? = "x"
    }
}
open class Base {
    open prop Auto int32 { get; set; }
}
class Derived : Base {
    override prop Auto int32 {
        get {
            Box.G = nil
            return 1
        }
        set { }
    }
}
func Run(ref text string?, b Base) int32 {
    if text == nil { return 0 }
    let n = b.Auto
    return text.Length + n
}
Console.WriteLine(Run(ref Box.G, Derived()))`, "GS0158@22:17", "reject", "", "R14"}
            yield []object{"z03_5599_interface_property_read_removes_a_by_reference_fact_R14", `import System
class Box {
    shared {
        var G string? = "x"
    }
}
interface ICounter { prop Auto int32 { get; } }
class Clearing : ICounter {
    prop Auto int32 {
        get {
            Box.G = nil
            return 1
        }
    }
}
func Run(ref text string?, c ICounter) int32 {
    if text == nil { return 0 }
    let n = c.Auto
    return text.Length + n
}
Console.WriteLine(Run(ref Box.G, Clearing()))`, "GS0158@19:17", "reject", "", "R14"}
            yield []object{"z04_5599_auto_property_that_is_not_open_keeps_the_fact_R14", `import System
class Box {
    shared {
        var G string? = "x"
    }
}
open class Base {
    prop Auto int32 { get; set; }
}
class Derived : Base { }
func Run(ref text string?, b Base) int32 {
    if text == nil { return 0 }
    let n = b.Auto
    return text.Length + n
}
Console.WriteLine(Run(ref Box.G, Derived()))`, "", "run", "1", "R14"}
            yield []object{"z05_5599_auto_override_on_a_receiver_that_is_not_open_keeps_the_fact_R14", `import System
class Box {
    shared {
        var G string? = "x"
    }
}
open class Base {
    open prop Auto int32 {
        get {
            Box.G = nil
            return 1
        }
        set { }
    }
}
class Derived : Base {
    override prop Auto int32 { get; set; }
}
func Run(ref text string?, d Derived) int32 {
    if text == nil { return 0 }
    let n = d.Auto
    return text.Length + n
}
Console.WriteLine(Run(ref Box.G, Derived()))`, "", "run", "1", "R14"}
            yield []object{
                "z06_5599_inherited_open_auto_property_on_a_sealed_receiver_keeps_the_fact_R14",
                `import System
class Box {
    shared {
        var G string? = "x"
    }
}
open class Base {
    open prop Auto int32 { get; set; }
}
class Leaf : Base { }
func Run(ref text string?, d Leaf) int32 {
    if text == nil { return 0 }
    let n = d.Auto
    return text.Length + n
}
Console.WriteLine(Run(ref Box.G, Leaf()))`,
                "",
                "run",
                "1",
                "R14"
            }
            yield []object{"z07_5599_sealed_receiver_still_runs_an_inherited_computed_override_R14", `import System
class Box {
    shared {
        var G string? = "x"
    }
}
open class Base {
    open prop Auto int32 { get; set; }
}
open class Mid : Base {
    override prop Auto int32 {
        get {
            Box.G = nil
            return 1
        }
        set { }
    }
}
class Leaf : Mid { }
func Run(ref text string?, d Leaf) int32 {
    if text == nil { return 0 }
    let n = d.Auto
    return text.Length + n
}
Console.WriteLine(Run(ref Box.G, Leaf()))`, "GS0158@23:17", "reject", "", "R14"}
            yield []object{"z08_5599_auto_override_in_an_open_class_can_be_overridden_again_R14", `import System
class Box {
    shared {
        var G string? = "x"
    }
}
open class Base {
    open prop Auto int32 { get; set; }
}
open class Mid : Base {
    override prop Auto int32 { get; set; }
}
class Leaf : Mid {
    override prop Auto int32 {
        get {
            Box.G = nil
            return 1
        }
        set { }
    }
}
func Run(ref text string?, m Mid) int32 {
    if text == nil { return 0 }
    let n = m.Auto
    return text.Length + n
}
Console.WriteLine(Run(ref Box.G, Leaf()))`, "GS0158@25:17", "reject", "", "R14"}
            yield []object{"z09_5599_open_auto_property_write_removes_a_global_fact_R14", `import System
class C {
    var Value int32 = 1
}
open class Base {
    open prop Auto int32 { get; set; }
}
class Derived : Base {
    override prop Auto int32 {
        get -> 1
        set { g = nil }
    }
}
func Run(b Base) int32 {
    if g == nil { return 0 }
    b.Auto = 2
    return g.Value
}
var g C? = C{}
Console.WriteLine(Run(Derived()))`, "GS0158@17:14", "reject", "", "R14"}
            yield []object{"z10_5599_open_auto_property_in_a_condition_removes_a_global_fact_R14", `import System
class C {
    var Value int32 = 1
}
open class Base {
    open prop Auto int32 { get; set; }
}
class Derived : Base {
    override prop Auto int32 {
        get {
            g = nil
            return 1
        }
        set { }
    }
}
func Run(b Base) int32 {
    if g == nil { return 0 }
    if b.Auto == 1 {
        return g.Value
    }
    return 2
}
var g C? = C{}
Console.WriteLine(Run(Derived()))`, "GS0158@20:18", "reject", "", "R14"}
            yield []object{"z11_5599_open_auto_property_on_a_type_parameter_receiver_R14", `import System
class Box {
    shared {
        var G string? = "x"
    }
}
open class Base {
    open prop Auto int32 { get; set; }
}
class Derived : Base {
    override prop Auto int32 {
        get {
            Box.G = nil
            return 1
        }
        set { }
    }
}
func Run[T Base](ref text string?, b T) int32 {
    if text == nil { return 0 }
    let n = b.Auto
    return text.Length + n
}
Console.WriteLine(Run[Derived](ref Box.G, Derived()))`, "GS0158@22:17", "reject", "", "R14"}
            yield []object{"z12_5599_open_auto_property_in_a_property_pattern_R14", `import System
class Box {
    shared {
        var G string? = "x"
    }
}
open class Base {
    open prop Auto int32 { get; set; }
}
class Derived : Base {
    override prop Auto int32 {
        get {
            Box.G = nil
            return 1
        }
        set { }
    }
}
func Run(ref text string?, b Base) int32 {
    if text == nil { return 0 }
    if b is {Auto: 1} {
        return text.Length
    }
    return 2
}
Console.WriteLine(Run(ref Box.G, Derived()))`, "GS0158@22:21", "reject", "", "R14"}
            yield []object{"z13_5599_open_auto_property_read_kills_the_member_path_R14", `import System
class Pet {
    var Name string = "a"
}
open class Base {
    open prop Auto int32 { get; set; }
}
class Holder {
    let Pet Pet?
    init(p Pet?) { Pet = p }
}
func Run(h Holder, b Base) string {
    if h.Pet == nil { return "" }
    let n = b.Auto
    return h.Pet.Name
}
Console.WriteLine(Run(Holder(Pet()), Base()))`, "GS0158@15:18", "reject", "", "R14"}
            yield []object{"z14_5599_open_auto_property_read_removes_a_closure_assigned_fact_R14", `import System
class C {
    var Value int32 = 1
}
open class Base {
    open prop Auto int32 { get; set; }
}
class Derived : Base {
    var Clear () -> void = func() { }
    override prop Auto int32 {
        get {
            Clear()
            return 1
        }
        set { }
    }
}
func Run(d Derived) int32 {
    var x C? = C{}
    d.Clear = func() { x = nil }
    let b Base = d
    if x == nil { return 0 }
    let n = b.Auto
    return x.Value + n
}
Console.WriteLine(Run(Derived()))`, "GS0158@24:14", "reject", "", "R14"}
            yield []object{"z15_5599_initializer_of_a_construction_keeps_the_fact_R14", `import System
class Box {
    shared {
        var G string? = "x"
    }
}
open class Base {
    open prop Auto int32 { get; set; }
}
func Run(ref text string?) int32 {
    if text == nil { return 0 }
    let b = Base{Auto: 1}
    return text.Length + b.Auto * 0
}
Console.WriteLine(Run(ref Box.G))`, "", "run", "1", "R14"}
            yield []object{"z16_5599_property_pattern_on_a_sealed_receiver_keeps_the_fact_R14", `import System
class Box {
    shared {
        var G string? = "x"
    }
}
open class Base {
    open prop Auto int32 { get; set; }
}
class Leaf : Base { }
func Run(ref text string?, d Leaf) int32 {
    if text == nil { return 0 }
    if d is {Auto: 0} {
        return text.Length
    }
    return 2
}
Console.WriteLine(Run(ref Box.G, Leaf()))`, "", "run", "1", "R14"}
            yield []object{"z17_5599_constructor_store_of_a_get_only_auto_override_keeps_the_fact_R14", `import System
class C {
    var Value int32 = 1
}
open class Base {
    open prop P int32 { get; set; }
}
open class Mid : Base {
    override prop P int32 { get; }
    init() {
        if g == nil { return }
        P = 1
        Console.WriteLine(g.Value)
    }
}
var g C? = C{}
let m = Mid()
Console.WriteLine(m.P)`, "", "run", "1|1", "R14"}
            yield []object{"z18_5599_sealed_hierarchy_receiver_can_have_an_overriding_subclass_R14", `import System
class Box {
    shared {
        var G string? = "x"
    }
}
open class Base {
    open prop Auto int32 { get; set; }
}
sealed class Mid : Base { }
class Leaf : Mid {
    override prop Auto int32 {
        get {
            Box.G = nil
            return 1
        }
        set { }
    }
}
func Run(ref text string?, m Mid) int32 {
    if text == nil { return 0 }
    let n = m.Auto
    return text.Length + n
}
Console.WriteLine(Run(ref Box.G, Leaf()))`, "GS0158@23:17", "reject", "", "R14"}
            yield []object{
                "z19_5663_function_literal_converted_by_a_user_operator_removes_a_by_reference_fact_R12",
                `import System
struct Payload {
    var Raw int32
}
func operator implicit(f () -> int32) Payload {
    g = nil
    return Payload{Raw: f()}
}
func Use(p Payload) { }
func Run(ref text string?) int32 {
    if text == nil { return 0 }
    Use(func() int32 { return 1 })
    return text.Length
}
var g string? = "ab"
Console.WriteLine(Run(ref g))`,
                "GS0158@13:17",
                "reject",
                "",
                "R12"
            }
            yield []object{
                "z20_5663_arrow_lambda_converted_by_a_user_operator_removes_a_by_reference_fact_R12",
                `import System
struct Payload {
    var Raw int32
}
func operator implicit(f () -> int32) Payload {
    g = nil
    return Payload{Raw: f()}
}
func Use(p Payload) { }
func Run(ref text string?) int32 {
    if text == nil { return 0 }
    Use(() -> 1)
    return text.Length
}
var g string? = "ab"
Console.WriteLine(Run(ref g))`,
                "GS0158@13:17",
                "reject",
                "",
                "R12"
            }
            yield []object{
                "z21_5663_function_literal_converted_by_a_user_operator_in_a_loop_removes_a_by_reference_fact_R12",
                `import System
struct Payload {
    var Raw int32
}
func operator implicit(f () -> int32) Payload {
    g = nil
    return Payload{Raw: f()}
}
func Use(p Payload) { }
func Run(ref text string?) int32 {
    if text == nil { return 0 }
    var n = 0
    while text.Length > 0 && n < 3 {
        n++
        Use(func() int32 { return 1 })
    }
    return n
}
var g string? = "ab"
Console.WriteLine(Run(ref g))`,
                "GS0158@13:16",
                "reject",
                "",
                "R12"
            }
            yield []object{
                "z22_5663_function_literal_converted_by_a_user_operator_in_a_condition_removes_a_by_reference_fact_R18",
                `import System
struct Payload {
    var Raw int32
}
func operator implicit(f () -> int32) Payload {
    g = nil
    return Payload{Raw: f()}
}
func Check(p Payload) bool { return p.Raw > 0 }
func Run(ref text string?) int32 {
    if text == nil { return 0 }
    if Check(func() int32 { return 1 }) {
        return text.Length
    }
    return 2
}
var g string? = "ab"
Console.WriteLine(Run(ref g))`,
                "GS0158@13:21",
                "reject",
                "",
                "R18"
            }
            yield []object{
                "z23_5663_function_literal_passed_to_a_delegate_parameter_keeps_a_by_reference_fact_R12",
                `import System
struct Payload {
    var Raw int32
}
func operator implicit(f () -> int32) Payload {
    g = nil
    return Payload{Raw: f()}
}
func UseDelegate(f () -> int32) int32 { return f() }
func Run(ref text string?) int32 {
    if text == nil { return 0 }
    let v = UseDelegate(func() int32 { return 1 })
    return text.Length + v
}
var g string? = "ab"
Console.WriteLine(Run(ref g))`,
                "",
                "run",
                "3",
                "R12"
            }
            yield []object{
                "z24_5665_relational_pattern_operand_converted_by_a_user_operator_in_a_loop_removes_a_by_reference_fact_R12",
                `import System
struct Threshold {
    var Raw int32
}
func operator implicit(t Threshold) int32 {
    g = nil
    return t.Raw
}
func Run(ref text string?, n int32, threshold Threshold) int32 {
    if text == nil { return 0 }
    var k = 0
    while text.Length > 0 && k < 3 {
        k++
        if n is > threshold { /* Only the condition affects the tested path. */ }
    }
    return k
}
var g string? = "ab"
Console.WriteLine(Run(ref g, 5, Threshold{Raw: 1}))`,
                "GS0158@12:16",
                "reject",
                "",
                "R12"
            }
            yield []object{
                "z25_5665_relational_pattern_operand_converted_by_a_user_operator_in_a_condition_removes_a_by_reference_fact_R18",
                `import System
struct Threshold {
    var Raw int32
}
func operator implicit(t Threshold) int32 {
    g = nil
    return t.Raw
}
func Run(ref text string?, n int32, threshold Threshold) int32 {
    if text == nil { return 0 }
    if n is > threshold {
        return text.Length
    }
    return 2
}
var g string? = "ab"
Console.WriteLine(Run(ref g, 5, Threshold{Raw: 1}))`,
                "GS0158@12:21",
                "reject",
                "",
                "R18"
            }
            yield []object{
                "z26_5665_relational_pattern_operand_converted_by_a_user_operator_in_a_switch_case_removes_a_by_reference_fact_R19",
                `import System
struct Threshold {
    var Raw int32
}
func operator implicit(t Threshold) int32 {
    g = nil
    return t.Raw
}
func Run(ref text string?, n int32, threshold Threshold) int32 {
    if text == nil { return 0 }
    switch n {
        case > threshold {
            return text.Length
        }
        default {
            return 2
        }
    }
}
var g string? = "ab"
Console.WriteLine(Run(ref g, 5, Threshold{Raw: 1}))`,
                "GS0158@13:25",
                "reject",
                "",
                "R19"
            }
            yield []object{
                "z27_5665_relational_pattern_operand_converted_by_a_user_operator_in_a_switch_expression_removes_a_by_reference_fact_R19",
                `import System
struct Threshold {
    var Raw int32
}
func operator implicit(t Threshold) int32 {
    g = nil
    return t.Raw
}
func Run(ref text string?, n int32, threshold Threshold) int32 {
    if text == nil { return 0 }
    return switch n {
        case > threshold: text.Length
        default: 2
    }
}
var g string? = "ab"
Console.WriteLine(Run(ref g, 5, Threshold{Raw: 1}))`,
                "GS0158@12:32",
                "reject",
                "",
                "R19"
            }
            yield []object{
                "z28_5665_relational_pattern_without_a_conversion_operator_keeps_a_by_reference_fact_R12",
                `import System
struct Threshold {
    var Raw int32
}
func operator implicit(t Threshold) int32 {
    g = nil
    return t.Raw
}
func Run(ref text string?, n int32, limit int32) int32 {
    if text == nil { return 0 }
    if n is > limit {
        return text.Length
    }
    return 0
}
var g string? = "ab"
Console.WriteLine(Run(ref g, 5, 1))`,
                "",
                "run",
                "2",
                "R12"
            }
            yield []object{"z29_5663_lifted_user_conversion_in_an_initializer_removes_a_global_fact_R11", `import System
struct Token {
    var Raw int32
}
struct Payload {
    var Raw int32
}
func operator implicit(t Token) Payload {
    g = nil
    return Payload{Raw: t.Raw}
}
func Run(t Token?) int32 {
    if g == nil { return 0 }
    let p Payload? = t
    return g.Length
}
var g string? = "ab"
Console.WriteLine(Run(Token{Raw: 1}))`, "GS0158@15:14", "reject", "", "R11"}
            yield []object{"m01_5318_backward_goto_nonnull_variable_reassignment_R8a", `import System
func Run(fresh string) int32 {
    var x string? = nil
    x = "safe"
    var count = 0
    Again:
    let length = x.Length
    if count == 0 {
        count++
        x = fresh
        goto Again
    }
    return length
}
func Main() { Console.WriteLine(Run("next")) }`, "GS0158@7:20", "reject", "", "ADR-0213 R8 (a) (L2)"}
            yield []object{
                "m02_5671_closure_stored_in_an_external_function_value_in_a_backward_goto_span_kills_its_alias",
                `import System
class C {
    var Value int32 = 1
}
func Run(cb () -> void) int32 {
    var x C? = C{}
    let h = func() { x = nil }
    var g () -> void = cb
    var total = 0
    var i = 0
    Again:
    if x != nil {
        g()
        total += x.Value
    }
    g = h
    i++
    if i < 2 { goto Again }
    return total
}
func Main() { Console.WriteLine(Run(func() { })) }`,
                "GS0129@14:15 GS0158@14:20",
                "reject",
                "",
                "ADR-0213 section 11 (#5671)"
            }
            yield []object{
                "m03_5671_function_value_that_the_backward_goto_span_does_not_assign_stays_external",
                `import System
class C {
    var Value int32 = 1
}
func Run(cb () -> void) int32 {
    var x C? = C{}
    let h = func() { x = nil }
    var g () -> void = cb
    var total = 0
    var i = 0
    Again:
    if x != nil {
        g()
        total += x.Value
    }
    i++
    if i < 2 { goto Again }
    h()
    return total
}
func Main() { Console.WriteLine(Run(func() { })) }`,
                "",
                "run",
                "2",
                "ADR-0213 section 11 (#5671)"
            }
            yield []object{
                "m04_5671_named_function_stored_in_a_function_value_in_a_backward_goto_span_kills_its_alias",
                `import System
class C {
    var Value int32 = 1
}
func Other() { }
func Run(cb () -> void) int32 {
    var x C? = C{}
    let h = func() { x = nil }
    var g () -> void = cb
    var total = 0
    var i = 0
    Again:
    if x != nil {
        g()
        total += x.Value
    }
    g = Other
    i++
    if i < 2 { goto Again }
    h()
    return total
}
func Main() { Console.WriteLine(Run(func() { })) }`,
                "GS0129@15:15 GS0158@15:20",
                "reject",
                "",
                "ADR-0213 section 11 (#5671)"
            }
            yield []object{
                "m05_5671_closure_stored_in_an_external_function_value_after_a_loop_before_backward_goto_into_loop_kills_its_alias",
                `import System
class C {
    var Value int32 = 1
}
func Run(cb () -> void) int32 {
    var x C? = C{}
    let h = func() { x = nil }
    var g () -> void = cb
    var total = 0
    var i = 0
    var count = 0
    while count < 2 {
        if x != nil {
            g()
            total += x.Value
        }
        Inside:
        count++
        i++
    }
    g = h
    if i < 2 { goto Inside }
    return total
}
func Main() { Console.WriteLine(Run(func() { })) }`,
                "GS0129@15:19 GS0158@15:24",
                "reject",
                "",
                "ADR-0213 section 11 (#5671)"
            }
            yield []object{"m06_5301_member_path_and_guard_let_lifts_survive_unrelated_goto_R6", `import System
open class Animal {
    var Name string = "rex"
}
class Dog : Animal {
    func Bark() string { return "woof" }
}
class Box {
    let Pet Animal?
    init(p Animal?) { Pet = p }
}
func Run(b Box, s string?, skip bool) string {
    guard let p = b.Pet else { return "" }
    if b.Pet !is Dog { return "" }
    {
        if s == nil { return "" }
    }
    if skip { goto Done }
    Done:
    return b.Pet.Bark() + "-" + p.Name + "-" + s.Length.ToString()
}
func Main() { Console.WriteLine(Run(Box(Dog()), "ab", true)) }`, "", "run", "woof-rex-2", "R6 (#5301)"}
            yield []object{"m07_5301_goto_into_if_branch_after_assignment_does_not_lift_R6", `import System
func Run(cond bool, flag bool) int32 {
    var x string? = nil
    if cond {
        goto SkipAssign
    }
    if flag {
        x = "hello"
        SkipAssign:
        Console.WriteLine("reached")
    } else {
        x = "world"
    }
    return x.Length
}
func Main() { Console.WriteLine(Run(true, true)) }`, "GS0158@14:14", "reject", "", "R6 (#5301)"}
            yield []object{"m08_5301_goto_into_else_branch_of_early_exit_guard_does_not_lift_R6", `import System
func Run(cond bool) int32 {
    var x string? = nil
    if cond {
        goto InsideElse
    }
    if x == nil {
        return 0
    } else {
        InsideElse:
        Console.WriteLine("reached")
    }
    return x.Length
}
func Main() { Console.WriteLine(Run(true)) }`, "GS0158@13:14", "reject", "", "R6 (#5301)"}
            yield []object{"m09_5301_goto_into_switch_arm_in_if_branch_does_not_lift_R6", `import System
func Run(cond bool, flag bool, k int32) int32 {
    var x string? = nil
    if cond {
        goto InsideSwitch
    }
    if flag {
        x = "a"
        switch k {
            case 1 {
                InsideSwitch:
                Console.WriteLine("reached")
            }
            default {
            }
        }
    } else {
        x = "b"
    }
    return x.Length
}
func Main() { Console.WriteLine(Run(true, false, 1)) }`, "GS0158@20:14", "reject", "", "R6 (#5301)"}
            yield []object{"m10_5301_goto_after_defer_in_if_branch_does_not_lift_R6", `import System
func Run(cond bool, flag bool) int32 {
    var x string? = nil
    if cond {
        goto AfterDefer
    }
    if flag {
        x = "a"
        defer Console.WriteLine("cleanup")
        AfterDefer:
        Console.WriteLine("reached")
    } else {
        x = "b"
    }
    return x.Length
}
func Main() { Console.WriteLine(Run(true, false)) }`, "GS0158@15:14", "reject", "", "R6 (#5301)"}
            yield []object{"m11_5301_goto_into_early_exit_condition_does_not_lift_R6", `import System
func Run(skip bool) {
    var x string? = nil
    if skip {
        goto Inside
    }
    if x == nil || ({
        Inside:
        var marker = 0
        false
    }) {
        return
    }
    Console.WriteLine(x.Length)
}
func Main() { Run(true) }`, "GS0636@5:14 GS0158@14:25", "reject", "", "R6 (#5301)"}
            yield []object{"m12_5301_goto_into_if_join_condition_does_not_lift_R6", `import System
func Run(skip bool) {
    var x string? = nil
    if skip {
        goto Inside
    }
    if x != nil && ({
        Inside:
        var marker = 0
        true
    }) {
        Console.WriteLine("then")
    } else {
        x = "fallback"
    }
    Console.WriteLine(x.Length)
}
func Main() { Run(true) }`, "GS0636@5:14 GS0158@16:25", "reject", "", "R6 (#5301)"}
            yield []object{"m13_5301_nested_finally_with_break_establishes_narrowing_for_outer_goto_R6", `import System
func Run(jump bool) int32 {
    var x string? = nil
    try {
        if jump { goto Done }
    } finally {
        try {
        } finally {
            for {
                break
            }
            x = "safe"
        }
    }
    x = "again"
    Done:
    return x.Length
}
func Main() { Console.WriteLine(Run(true)) }`, "", "run", "4", "R6 (#5301)"}
            yield []object{
                "m14_5301_goto_into_condition_after_callable_alias_assignment_does_not_lift_R6",
                `import System
func Run(cb () -> void, skip bool) {
    var x string? = nil
    var g () -> void = func() { x = nil }
    if skip {
        goto Inside
    }
    if ({
        g = cb
        Inside:
        var marker = 0
        true
    }) {
        x = "safe"
        g()
    } else {
        x = "other"
    }
    Console.WriteLine(x.Length)
}
func Main() { Run(func() {}, true) }`,
                "GS0636@6:14 GS0158@19:25",
                "reject",
                "",
                "R6 (#5301)"
            }
            yield []object{"m15_5301_goto_into_switch_after_callable_alias_assignment_does_not_lift_R6", `import System
func Run(cb () -> void, skip bool, flag bool, k int32) {
    var x string? = nil
    var g () -> void = func() { x = nil }
    if skip {
        goto Inside
    }
    if flag {
        switch k {
            case 1 {
                g = cb
                Inside:
                Console.WriteLine("in switch")
            }
            default {
                g = cb
            }
        }
        x = "safe"
        g()
    } else {
        x = "other"
    }
    Console.WriteLine(x.Length)
}
func Main() { Run(func() {}, true, false, 1) }`, "GS0158@24:25", "reject", "", "R6 (#5301)"}
            yield []object{"m16_5301_goto_into_try_after_callable_alias_assignment_does_not_lift_R6", `import System
func Run(cb () -> void, skip bool, flag bool) {
    var x string? = nil
    var g () -> void = func() { x = nil }
    if skip {
        goto Inside
    }
    if flag {
        try {
            g = cb
            Inside:
            Console.WriteLine("in try")
        } finally {
            Console.WriteLine("finally")
        }
        x = "safe"
        g()
    } else {
        x = "other"
    }
    Console.WriteLine(x.Length)
}
func Main() { Run(func() {}, true, false) }`, "GS0158@21:25", "reject", "", "R6 (#5301)"}
            yield []object{
                "m17_5301_goto_to_labeled_if_after_callable_alias_assignment_does_not_lift_R6",
                `import System
func Run(cb () -> void, skip bool, flag bool) {
    var x string? = nil
    var g () -> void = func() { x = nil }
    if skip {
        goto L
    }
    g = cb
    L:
    if flag {
        x = "safe"
        g()
    } else {
        x = "other"
    }
    Console.WriteLine(x.Length)
}
func Main() { Run(func() {}, true, true) }`,
                "GS0158@16:25",
                "reject",
                "",
                "R6 (#5301)"
            }
            yield []object{"m18_5301_goto_into_if_condition_after_return_in_branch_does_not_lift_R6", `import System
func Run(skip bool, flag bool) {
    var x string? = nil
    if skip {
        goto Inside
    }
    if flag {
        return
        if ({
            Inside:
            var marker = 0
            true
        }) {
            Console.WriteLine("reached")
        }
    } else {
        x = "other"
    }
    Console.WriteLine(x.Length)
}
func Main() { Run(true, false) }`, "GS0636@5:14 GS0158@19:25", "reject", "", "R6 (#5301)"}
            yield []object{"m19_5301_dead_block_bodied_arrow_lambda_label_does_not_leak_reachability_R6", `import System
func Run() int32 {
    var x string? = nil
    x = "safe"
    goto Done
    let unused = () -> {
        Again:
        var marker = 0
        if false {
            goto Again
        }
        0
    }
    x = nil
    goto Done
    Done:
    return x.Length
}
func Main() { Console.WriteLine(Run()) }`, "", "run", "4", "R6 (#5301)"}
        }

        private func RunDotnet(assemblyPath string)(Exit int32, Stdout string, Stderr string) {
            let psi = ProcessStartInfo("dotnet", "\"$assemblyPath\""){
                RedirectStandardOutput = true,
                RedirectStandardError = true,
                UseShellExecute = false,
                WorkingDirectory = Path.GetDirectoryName(assemblyPath) ?? "."
            }
            using let process = Process.Start(psi) ?? throw InvalidOperationException("could not start dotnet")
            let stdout = process.StandardOutput.ReadToEndAsync()
            let stderr = process.StandardError.ReadToEndAsync()
            if !process.WaitForExit(RunTimeout) {
                try {
                    process.Kill(entireProcessTree: true)
                } catch (InvalidOperationException) {
                    // The process exited between the timeout and the kill.
                }
                return (-1, "", "timed out after ${RunTimeout / 1000}s.")
            }
            return (process.ExitCode, stdout.GetAwaiter().GetResult(), stderr.GetAwaiter().GetResult())
        }

        private func TrustedPlatformAssemblies() IEnumerable[string] {
            let tpa string? = AppContext.GetData("TRUSTED_PLATFORM_ASSEMBLIES") as string
            if string.IsNullOrEmpty(tpa) {
                return Enumerable.Empty[string]()
            }
            let framework = Path.GetDirectoryName(typeof(object).Assembly.Location)
            return tpa
                .Split(Path.PathSeparator)
                .Where((path string) -> File.Exists(path) && Path.GetDirectoryName(path) == framework)
        }
    }
}
