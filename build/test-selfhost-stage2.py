#!/usr/bin/env python3
"""ADR-0154 regression tests for the ADR-0198 stage-2 controller."""

from __future__ import annotations

import importlib.util
import base64
import dataclasses
import hashlib
import hmac
import json
import io
import os
import shutil
import tarfile
import tempfile
import struct
import subprocess
import sys
import unittest
import xml.etree.ElementTree as ET
import zipfile
from pathlib import Path

REPO = Path(__file__).resolve().parents[1]
DRIVER = REPO / "build" / "selfhost-stage2.py"
ARTIFACTS = REPO / "build" / ".stage2-test-artifacts"
_PE_SPEC = importlib.util.spec_from_file_location("selfhost_pe", REPO / "build" / "selfhost_pe.py")
if _PE_SPEC is None or _PE_SPEC.loader is None:
    raise RuntimeError("cannot load build/selfhost_pe.py")
pe = importlib.util.module_from_spec(_PE_SPEC)
sys.modules[_PE_SPEC.name] = pe
_PE_SPEC.loader.exec_module(pe)
_DRIVER_SPEC = importlib.util.spec_from_file_location("selfhost_stage2", DRIVER)
if _DRIVER_SPEC is None or _DRIVER_SPEC.loader is None:
    raise RuntimeError("cannot load build/selfhost-stage2.py")
stage2 = importlib.util.module_from_spec(_DRIVER_SPEC)
sys.modules[_DRIVER_SPEC.name] = stage2
_DRIVER_SPEC.loader.exec_module(stage2)


def run_driver(
    *arguments: object, env: dict[str, str] | None = None,
) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        [sys.executable, str(DRIVER), *(str(argument) for argument in arguments)],
        cwd=REPO, text=True, capture_output=True, env=env)


def mutate(source: Path, destination: Path, offset: int, value: int | None = None) -> None:
    data = bytearray(source.read_bytes())
    data[offset] = value if value is not None else data[offset] ^ 1
    destination.write_bytes(data)


def remove_tree(path: Path) -> None:
    if path.exists():
        for child in path.rglob("*"):
            try:
                os.chmod(child, 0o700 if child.is_dir() else 0o600)
            except FileNotFoundError:
                pass
        os.chmod(path, 0o700)
        shutil.rmtree(path)


class PeComparisonTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        remove_tree(ARTIFACTS)
        project = ARTIFACTS / "fixture"
        project.mkdir(parents=True)
        (project / "Fixture.csproj").write_text(
            """<Project Sdk="Microsoft.NET.Sdk">
  <PropertyGroup>
    <TargetFramework>net10.0</TargetFramework>
    <OutputType>Exe</OutputType>
    <Optimize>true</Optimize>
    <Deterministic>true</Deterministic>
  </PropertyGroup>
  <ItemGroup>
    <EmbeddedResource Include="payload.bin" />
  </ItemGroup>
</Project>
""", encoding="utf-8")
        (project / "Program.cs").write_text(
            """using System;

[assembly: Bytes(1,2,3,4,5,6,7,8,9,10,11,12,13,14,15,16)]

[AttributeUsage(AttributeTargets.Assembly)]
sealed class BytesAttribute(params byte[] value) : Attribute;

static class Program
{
    static readonly byte[] Data =
        [1,2,3,4,5,6,7,8,9,10,11,12,13,14,15,16];

    static int Fat(int value)
    {
        try
        {
            if (value == 0) throw new InvalidOperationException();
            return value + 0x123456;
        }
        catch (InvalidOperationException)
        {
            return -1;
        }
        catch (SystemException)
        {
            return -2;
        }
    }

    static int Main() => Fat(Data[0]);
}
""", encoding="utf-8")
        (project / "payload.bin").write_bytes(b"ADR0198-MANAGED-RESOURCE-MARKER")
        result = subprocess.run(
            ["dotnet", "build", "Fixture.csproj", "-c", "Release", "--nologo",
             "-p:ImportDirectoryBuildProps=false",
             "-p:ImportDirectoryBuildTargets=false",
             "-p:TreatWarningsAsErrors=false"],
            cwd=project, text=True, capture_output=True)
        if result.returncode != 0:
            raise RuntimeError(result.stdout + result.stderr)
        cls.fixture = project / "bin" / "Release" / "net10.0" / "Fixture.dll"
        cls.mutants = ARTIFACTS / "mutants"
        cls.mutants.mkdir()
        helper_script = ARTIFACTS / "PeBodyMutations.cs"
        shutil.copy2(REPO / "build" / "selfhost" / "PeBodyMutations.cs", helper_script)
        helper_env = {**os.environ, "NuGetAudit": "false", "TreatWarningsAsErrors": "false"}
        helper = subprocess.run(
            ["dotnet", "run", str(helper_script),
             "--", str(cls.fixture), str(cls.mutants)],
            cwd=REPO, text=True, capture_output=True, env=helper_env)
        if helper.returncode != 0:
            raise RuntimeError(helper.stdout + helper.stderr)
        helper = subprocess.run(
            ["dotnet", "run", str(helper_script),
             "--", str(cls.fixture), str(cls.mutants), "--runtime-header"],
            cwd=REPO, text=True, capture_output=True, env=helper_env)
        if helper.returncode != 0:
            raise RuntimeError(helper.stdout + helper.stderr)

    @classmethod
    def tearDownClass(cls) -> None:
        remove_tree(ARTIFACTS)

    def assert_different(self, mutant: Path) -> None:
        result = run_driver("--compare-pe", self.fixture, mutant)
        self.assertEqual(1, result.returncode, result.stdout + result.stderr)
        self.assertFalse(json.loads(result.stdout)["normalizedEqual"])

    def test_same_complete_pe_is_equal(self) -> None:
        result = run_driver("--compare-pe", self.fixture, self.fixture)
        self.assertEqual(0, result.returncode, result.stdout + result.stderr)
        self.assertTrue(json.loads(result.stdout)["normalizedEqual"])

    def test_only_structural_mvid_slot_is_ignored(self) -> None:
        mutant = self.mutants / "mvid-only.dll"
        layout = pe.inspect_layout(self.fixture.read_bytes())
        mutate(self.fixture, mutant, layout.mvid_offset)
        result = run_driver("--compare-pe", self.fixture, mutant)
        self.assertEqual(0, result.returncode, result.stdout + result.stderr)
        report = json.loads(result.stdout)
        self.assertTrue(report["normalizedEqual"])
        self.assertFalse(report["rawEqual"])

    def test_repeated_mvid_bytes_in_attribute_are_not_ignored(self) -> None:
        marker = bytes(range(1, 17))
        base = bytearray(self.fixture.read_bytes())
        marker_offset = base.find(marker)
        self.assertGreater(marker_offset, 0)
        layout = pe.inspect_layout(base)
        base[marker_offset:marker_offset + 16] = base[layout.mvid_offset:layout.mvid_offset + 16]
        left = self.mutants / "attribute-mvid-left.dll"
        right = self.mutants / "attribute-mvid-right.dll"
        left.write_bytes(base)
        base[marker_offset] ^= 1
        right.write_bytes(base)
        self.assert_different(right)
        result = run_driver("--compare-pe", left, right)
        self.assertEqual(1, result.returncode, result.stdout + result.stderr)

    def test_coff_machine_mutation_is_rejected(self) -> None:
        data = self.fixture.read_bytes()
        pe_offset = struct.unpack_from("<I", data, 0x3C)[0]
        mutant = self.mutants / "machine.dll"
        mutate(self.fixture, mutant, pe_offset + 4)
        self.assert_different(mutant)

    def test_section_raw_data_overlapping_pe_headers_is_rejected(self) -> None:
        data = bytearray(self.fixture.read_bytes())
        pe_offset = struct.unpack_from("<I", data, 0x3C)[0]
        optional_size = struct.unpack_from("<H", data, pe_offset + 20)[0]
        first_section = pe_offset + 24 + optional_size
        struct.pack_into("<I", data, first_section + 20, 0)
        mutant = self.mutants / "section-header-alias.dll"
        mutant.write_bytes(data)
        result = run_driver("--compare-pe", self.fixture, mutant)
        self.assertEqual(2, result.returncode)
        self.assertIn("section raw data overlaps PE headers", result.stderr)

    def test_coff_symbol_table_and_legacy_tables_are_rejected(self) -> None:
        data = bytearray(self.fixture.read_bytes())
        pe_offset = struct.unpack_from("<I", data, 0x3C)[0]
        optional_size = struct.unpack_from("<H", data, pe_offset + 20)[0]
        first_section = pe_offset + 24 + optional_size
        cases = {
            "symbol table pointer": (pe_offset + 12, "<I", 0x100),
            "symbol count": (pe_offset + 16, "<I", 1),
            "relocation pointer": (first_section + 24, "<I", 0x100),
            "line-number pointer": (first_section + 28, "<I", 0x100),
            "relocation count": (first_section + 32, "<H", 1),
            "line-number count": (first_section + 34, "<H", 1),
        }
        for name, (offset, fmt, value) in cases.items():
            mutated = bytearray(data)
            struct.pack_into(fmt, mutated, offset, value)
            mutant = self.mutants / f"{name.replace(' ', '-')}.dll"
            mutant.write_bytes(mutated)
            with self.subTest(name):
                result = run_driver("--compare-pe", self.fixture, mutant)
                self.assertEqual(2, result.returncode, result.stdout + result.stderr)

    def test_overlapping_virtual_section_ranges_are_rejected(self) -> None:
        data = bytearray(self.fixture.read_bytes())
        pe_offset = struct.unpack_from("<I", data, 0x3C)[0]
        optional_size = struct.unpack_from("<H", data, pe_offset + 20)[0]
        section_count = struct.unpack_from("<H", data, pe_offset + 6)[0]
        self.assertGreaterEqual(section_count, 2)
        first = pe_offset + 24 + optional_size
        second = first + 40
        # Give the second section the first one's virtual address while its raw
        # data stays disjoint: the same RVA now maps to two sections.
        data[second + 12:second + 16] = data[first + 12:first + 16]
        mutant = self.mutants / "overlapping-virtual-sections.dll"
        mutant.write_bytes(data)
        result = run_driver("--compare-pe", self.fixture, mutant)
        self.assertEqual(2, result.returncode, result.stdout + result.stderr)
        self.assertIn("overlapping PE section virtual ranges", result.stderr)

    def test_managed_native_header_is_rejected(self) -> None:
        data = bytearray(self.fixture.read_bytes())
        layout = pe.inspect_layout(data)
        pe_offset = struct.unpack_from("<I", data, 0x3C)[0]
        optional = pe_offset + 24
        magic = struct.unpack_from("<H", data, optional)[0]
        directories = optional + (112 if magic == 0x20B else 96)
        clr_rva = struct.unpack_from("<I", data, directories + 14 * 8)[0]
        # Resolve the CLR header's file offset through the section table.
        section_count = struct.unpack_from("<H", data, pe_offset + 6)[0]
        optional_size = struct.unpack_from("<H", data, pe_offset + 20)[0]
        clr_offset = None
        for index in range(section_count):
            section = optional + optional_size + index * 40
            virtual_address, raw_size, raw_offset = struct.unpack_from(
                "<III", data, section + 12)[0], *struct.unpack_from("<II", data, section + 16)
            if virtual_address <= clr_rva < virtual_address + raw_size:
                clr_offset = raw_offset + clr_rva - virtual_address
        self.assertIsNotNone(clr_offset)
        struct.pack_into("<II", data, clr_offset + 64, layout.mvid_offset, 16)
        mutant = self.mutants / "managed-native-header.dll"
        mutant.write_bytes(data)
        result = run_driver("--compare-pe", self.fixture, mutant)
        self.assertEqual(2, result.returncode, result.stdout + result.stderr)
        self.assertIn("ReadyToRun", result.stderr)

    def test_section_table_outside_size_of_headers_is_rejected(self) -> None:
        data = bytearray(self.fixture.read_bytes())
        pe_offset = struct.unpack_from("<I", data, 0x3C)[0]
        optional_size = struct.unpack_from("<H", data, pe_offset + 20)[0]
        section_count = struct.unpack_from("<H", data, pe_offset + 6)[0]
        table_end = pe_offset + 24 + optional_size + section_count * 40
        # Shrink SizeOfHeaders so it ends inside the section table, as a crafted
        # image would to let section raw data alias the section headers.
        struct.pack_into("<I", data, pe_offset + 24 + 60, table_end - 1)
        mutant = self.mutants / "section-table-outside-headers.dll"
        mutant.write_bytes(data)
        result = run_driver("--compare-pe", self.fixture, mutant)
        self.assertEqual(2, result.returncode)
        self.assertIn("section table exceeds SizeOfHeaders", result.stderr)

    def test_managed_resource_mutation_is_rejected(self) -> None:
        data = self.fixture.read_bytes()
        offset = data.find(b"ADR0198-MANAGED-RESOURCE-MARKER")
        self.assertGreater(offset, 0)
        mutant = self.mutants / "resource.dll"
        mutate(self.fixture, mutant, offset)
        self.assert_different(mutant)

    def test_non_mvid_metadata_mutation_is_rejected(self) -> None:
        data = self.fixture.read_bytes()
        offset = data.find(b"Fixture")
        self.assertGreater(offset, 0)
        mutant = self.mutants / "metadata.dll"
        mutate(self.fixture, mutant, offset)
        self.assert_different(mutant)

    def test_method_header_mutation_is_rejected(self) -> None:
        self.assert_different(self.mutants / "header-only.dll")

    def test_exception_region_mutation_is_rejected(self) -> None:
        self.assert_different(self.mutants / "eh-only.dll")

    def test_clr_entrypoint_mutation_is_rejected(self) -> None:
        self.assert_different(self.mutants / "entrypoint-only.dll")

    def test_clr_flags_mutation_is_rejected(self) -> None:
        self.assert_different(self.mutants / "flags-only.dll")

    def test_zero_mvid_index_is_rejected(self) -> None:
        data = bytearray(self.fixture.read_bytes())
        layout = pe.inspect_layout(data)
        data[layout.mvid_index_offset:layout.mvid_index_offset + layout.guid_index_size] = \
            bytes(layout.guid_index_size)
        mutant = self.mutants / "zero-mvid.dll"
        mutant.write_bytes(data)
        result = run_driver("--compare-pe", self.fixture, mutant)
        self.assertEqual(2, result.returncode)
        self.assertIn("zero GUID index", result.stderr)

    def test_out_of_range_mvid_index_is_rejected(self) -> None:
        data = bytearray(self.fixture.read_bytes())
        layout = pe.inspect_layout(data)
        invalid = layout.guid_stream_size // 16 + 2
        data[layout.mvid_index_offset:layout.mvid_index_offset + layout.guid_index_size] = \
            invalid.to_bytes(layout.guid_index_size, "little")
        mutant = self.mutants / "range-mvid.dll"
        mutant.write_bytes(data)
        result = run_driver("--compare-pe", self.fixture, mutant)
        self.assertEqual(2, result.returncode)
        self.assertIn("outside the #GUID stream", result.stderr)

    def test_duplicate_module_rows_are_rejected(self) -> None:
        data = bytearray(self.fixture.read_bytes())
        layout = pe.inspect_layout(data)
        struct.pack_into("<I", data, layout.module_row_count_offset, 2)
        mutant = self.mutants / "duplicate-module.dll"
        mutant.write_bytes(data)
        result = run_driver("--compare-pe", self.fixture, mutant)
        self.assertEqual(2, result.returncode)
        self.assertIn("exactly one Module row", result.stderr)

    def test_truncated_metadata_table_rows_are_rejected(self) -> None:
        data = bytearray(self.fixture.read_bytes())
        layout = pe.inspect_layout(data)
        self.assertGreater(layout.type_def_row_count_offset, 0)
        struct.pack_into("<I", data, layout.type_def_row_count_offset, 0xffffffff)
        mutant = self.mutants / "truncated-table-rows.dll"
        mutant.write_bytes(data)
        result = run_driver("--compare-pe", self.fixture, mutant)
        self.assertEqual(2, result.returncode)
        self.assertIn("metadata table 2", result.stderr)

    def test_mvid_overlapping_method_body_is_rejected(self) -> None:
        data = bytearray(self.fixture.read_bytes())
        layout = pe.inspect_layout(data)
        self.assertGreater(layout.method_def_rows_offset, 0)
        struct.pack_into(
            "<I", data, layout.method_def_rows_offset, layout.mvid_rva)
        mutant = self.mutants / "mvid-method-body-alias.dll"
        mutant.write_bytes(data)
        result = run_driver("--compare-pe", self.fixture, mutant)
        self.assertEqual(2, result.returncode)
        self.assertIn("overlaps a method body", result.stderr)

    def test_semantic_guid_metadata_tables_are_rejected(self) -> None:
        for table in (48, 55):
            with self.subTest(table=table):
                data = bytearray(self.fixture.read_bytes())
                layout = pe.inspect_layout(data)
                valid = struct.unpack_from("<Q", data, layout.tables_valid_offset)[0]
                struct.pack_into(
                    "<Q", data, layout.tables_valid_offset, valid | (1 << table))
                struct.pack_into("<I", data, layout.metadata_rows_offset, 1)
                mutant = self.mutants / f"semantic-guid-table-{table}.dll"
                mutant.write_bytes(data)
                result = run_driver("--compare-pe", self.fixture, mutant)
                self.assertEqual(2, result.returncode)
                self.assertIn(
                    f"metadata table {table} has unsupported semantic GUID columns",
                    result.stderr)

    def test_mvid_aliasing_enc_id_is_rejected(self) -> None:
        data = bytearray(self.fixture.read_bytes())
        layout = pe.inspect_layout(data)
        mvid_index = data[
            layout.mvid_index_offset:
            layout.mvid_index_offset + layout.guid_index_size]
        data[
            layout.enc_id_index_offset:
            layout.enc_id_index_offset + layout.guid_index_size] = mvid_index
        mutant = self.mutants / "aliased-mvid.dll"
        mutant.write_bytes(data)
        result = run_driver("--compare-pe", self.fixture, mutant)
        self.assertEqual(2, result.returncode)
        self.assertIn("aliases another semantic Module GUID", result.stderr)

    def test_mvid_overlapping_pe_resource_directory_is_rejected(self) -> None:
        data = bytearray(self.fixture.read_bytes())
        layout = pe.inspect_layout(data)
        struct.pack_into(
            "<II", data, layout.pe_resource_directory_offset,
            layout.mvid_rva, 16)
        mutant = self.mutants / "mvid-pe-resource-alias.dll"
        mutant.write_bytes(data)
        result = run_driver("--compare-pe", self.fixture, mutant)
        self.assertEqual(2, result.returncode)
        self.assertIn("overlaps PE data directory 2", result.stderr)

    def test_mvid_overlapping_clr_resource_directory_is_rejected(self) -> None:
        data = bytearray(self.fixture.read_bytes())
        layout = pe.inspect_layout(data)
        struct.pack_into(
            "<II", data, layout.clr_resources_directory_offset,
            layout.mvid_rva, 16)
        mutant = self.mutants / "mvid-clr-resource-alias.dll"
        mutant.write_bytes(data)
        result = run_driver("--compare-pe", self.fixture, mutant)
        self.assertEqual(2, result.returncode)
        self.assertIn("overlaps CLR managed resources", result.stderr)

    def test_mvid_overlapping_indirect_native_resource_is_rejected(self) -> None:
        data = bytearray(self.fixture.read_bytes())
        layout = pe.inspect_layout(data)
        marker = data.find(b"ADR0198-MANAGED-RESOURCE-MARKER")
        self.assertGreater(marker, 4)
        resource = marker - 4
        resource_rva = struct.unpack_from(
            "<I", data, layout.clr_resources_directory_offset)[0]
        data[resource:resource + 40] = bytes(40)
        struct.pack_into("<H", data, resource + 14, 1)
        struct.pack_into("<II", data, resource + 16, 1, 24)
        struct.pack_into(
            "<IIII", data, resource + 24, layout.mvid_rva, 16, 0, 0)
        struct.pack_into(
            "<II", data, layout.pe_resource_directory_offset,
            resource_rva, 40)
        mutant = self.mutants / "mvid-native-resource-payload.dll"
        mutant.write_bytes(data)
        result = run_driver("--compare-pe", self.fixture, mutant)
        self.assertEqual(2, result.returncode)
        self.assertIn("overlaps a PE resource payload", result.stderr)

    def test_out_of_range_native_resource_name_is_rejected(self) -> None:
        data = bytearray(self.fixture.read_bytes())
        layout = pe.inspect_layout(data)
        marker = data.find(b"ADR0198-MANAGED-RESOURCE-MARKER")
        self.assertGreater(marker, 4)
        resource = marker - 4
        resource_rva = struct.unpack_from(
            "<I", data, layout.clr_resources_directory_offset)[0]
        data[resource:resource + 40] = bytes(40)
        struct.pack_into("<H", data, resource + 12, 1)
        struct.pack_into("<II", data, resource + 16, 0x80000027, 24)
        struct.pack_into("<IIII", data, resource + 24, 0, 0, 0, 0)
        struct.pack_into(
            "<II", data, layout.pe_resource_directory_offset,
            resource_rva, 40)
        mutant = self.mutants / "invalid-native-resource-name.dll"
        mutant.write_bytes(data)
        result = run_driver("--compare-pe", self.fixture, mutant)
        self.assertEqual(2, result.returncode)
        self.assertIn("PE resource directory name", result.stderr)

    def test_mvid_overlapping_vtable_fixup_payload_is_rejected(self) -> None:
        data = bytearray(self.fixture.read_bytes())
        layout = pe.inspect_layout(data)
        marker = data.find(b"ADR0198-MANAGED-RESOURCE-MARKER")
        self.assertGreater(marker, 4)
        table = marker - 4
        table_rva = struct.unpack_from(
            "<I", data, layout.clr_resources_directory_offset)[0]
        struct.pack_into("<IHH", data, table, layout.mvid_rva, 1, 1)
        struct.pack_into(
            "<II", data, layout.clr_resources_directory_offset + 24,
            table_rva, 8)
        mutant = self.mutants / "mvid-vtable-fixup-payload.dll"
        mutant.write_bytes(data)
        result = run_driver("--compare-pe", self.fixture, mutant)
        self.assertEqual(2, result.returncode)
        self.assertIn("overlaps a CLR vtable-fixup payload", result.stderr)

    def test_mvid_overlapping_debug_payload_is_rejected(self) -> None:
        data = bytearray(self.fixture.read_bytes())
        layout = pe.inspect_layout(data)
        self.assertGreaterEqual(layout.debug_directory_size, 28)
        struct.pack_into(
            "<III", data, layout.debug_directory_offset + 16,
            16, layout.mvid_rva, layout.mvid_offset)
        mutant = self.mutants / "mvid-debug-payload-alias.dll"
        mutant.write_bytes(data)
        result = run_driver("--compare-pe", self.fixture, mutant)
        self.assertEqual(2, result.returncode)
        self.assertIn("overlaps PE debug payload 0", result.stderr)

    def test_mvid_aliasing_native_entrypoints_is_rejected(self) -> None:
        layout = pe.inspect_layout(self.fixture.read_bytes())
        for name, mutate_layout in (
            ("pe", lambda data: struct.pack_into(
                "<I", data, layout.optional_entrypoint_offset, layout.mvid_rva)),
            ("clr", lambda data: (
                struct.pack_into("<I", data, layout.clr_flags_offset, 0x10),
                struct.pack_into(
                    "<I", data, layout.clr_entrypoint_offset, layout.mvid_rva),
            )),
        ):
            with self.subTest(entrypoint=name):
                data = bytearray(self.fixture.read_bytes())
                mutate_layout(data)
                mutant = self.mutants / f"mvid-{name}-entrypoint-alias.dll"
                mutant.write_bytes(data)
                result = run_driver("--compare-pe", self.fixture, mutant)
                self.assertEqual(2, result.returncode)
                self.assertIn("native entry point", result.stderr)

    def test_mvid_aliasing_import_name_is_rejected(self) -> None:
        data = bytearray(self.fixture.read_bytes())
        layout = pe.inspect_layout(data)
        self.assertGreater(layout.import_directory_offset, 0)
        struct.pack_into(
            "<I", data, layout.import_directory_offset + 12,
            layout.mvid_rva)
        mutant = self.mutants / "mvid-import-name-alias.dll"
        mutant.write_bytes(data)
        result = run_driver("--compare-pe", self.fixture, mutant)
        self.assertEqual(2, result.returncode)
        self.assertIn("PE import", result.stderr)

    def test_mvid_aliasing_import_address_thunk_is_rejected(self) -> None:
        data = bytearray(self.fixture.read_bytes())
        layout = pe.inspect_layout(data)
        self.assertGreater(layout.import_directory_offset, 0)
        struct.pack_into(
            "<I", data, layout.import_directory_offset + 16,
            layout.mvid_rva)
        mutant = self.mutants / "mvid-import-address-thunk-alias.dll"
        mutant.write_bytes(data)
        result = run_driver("--compare-pe", self.fixture, mutant)
        self.assertEqual(2, result.returncode)
        self.assertIn("PE import address thunk", result.stderr)

    def test_mvid_aliasing_relocation_target_is_rejected(self) -> None:
        data = bytearray(self.fixture.read_bytes())
        layout = pe.inspect_layout(data)
        self.assertGreater(layout.relocation_directory_offset, 0)
        page = layout.mvid_rva & ~0xfff
        entry = 0x3000 | (layout.mvid_rva - page)
        struct.pack_into(
            "<I", data, layout.relocation_directory_offset, page)
        struct.pack_into(
            "<H", data, layout.relocation_directory_offset + 8, entry)
        mutant = self.mutants / "mvid-relocation-alias.dll"
        mutant.write_bytes(data)
        result = run_driver("--compare-pe", self.fixture, mutant)
        self.assertEqual(2, result.returncode)
        self.assertIn("overlaps a PE relocation target", result.stderr)

    def test_mvid_overlapping_field_rva_data_is_rejected(self) -> None:
        data = bytearray(self.fixture.read_bytes())
        layout = pe.inspect_layout(data)
        self.assertGreater(layout.field_rva_rows_offset, 0)
        struct.pack_into(
            "<I", data, layout.field_rva_rows_offset, layout.mvid_rva - 1)
        mutant = self.mutants / "mvid-field-rva-alias.dll"
        mutant.write_bytes(data)
        result = run_driver("--compare-pe", self.fixture, mutant)
        self.assertEqual(2, result.returncode)
        self.assertIn("overlaps field RVA data", result.stderr)

    def test_zero_sized_method_data_section_is_rejected(self) -> None:
        data = bytearray(self.fixture.read_bytes())
        layout = pe.inspect_layout(data)
        self.assertGreater(layout.method_data_section_offset, 0)
        data[
            layout.method_data_section_offset + 1:
            layout.method_data_section_offset + 4] = bytes(3)
        mutant = self.mutants / "zero-method-data-section.dll"
        mutant.write_bytes(data)
        result = run_driver("--compare-pe", self.fixture, mutant)
        self.assertEqual(2, result.returncode)
        self.assertIn("invalid method data section size", result.stderr)

    def test_truncated_guid_stream_is_rejected(self) -> None:
        data = bytearray(self.fixture.read_bytes())
        layout = pe.inspect_layout(data)
        name = data.find(b"#GUID\0")
        self.assertGreater(name, 4)
        struct.pack_into("<I", data, name - 4, layout.guid_stream_size - 1)
        mutant = self.mutants / "truncated-guid.dll"
        mutant.write_bytes(data)
        result = run_driver("--compare-pe", self.fixture, mutant)
        self.assertEqual(2, result.returncode)
        self.assertIn("truncated #GUID stream", result.stderr)

    def test_truncated_metadata_is_rejected(self) -> None:
        mutant = self.mutants / "truncated.dll"
        mutant.write_bytes(self.fixture.read_bytes()[:-32])
        result = run_driver("--compare-pe", self.fixture, mutant)
        self.assertEqual(2, result.returncode)

    def test_stream_overlapping_metadata_headers_is_rejected(self) -> None:
        data = bytearray(self.fixture.read_bytes())
        name = data.find(b"#GUID\0")
        self.assertGreater(name, 8)
        struct.pack_into("<I", data, name - 8, 0)
        mutant = self.mutants / "guid-in-headers.dll"
        mutant.write_bytes(data)
        result = run_driver("--compare-pe", self.fixture, mutant)
        self.assertEqual(2, result.returncode)
        self.assertIn("overlaps", result.stderr)


class TestSelectionTests(unittest.TestCase):
    def test_floors_are_loaded_strictly(self) -> None:
        spec = importlib.util.spec_from_file_location(
            "stage2_test_filter", REPO / "build" / "selfhost" / "stage2-test-filter.py")
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        projects = ["test/Core.Tests/Core.Tests.gsproj", "test/Compiler.Tests/Compiler.Tests.gsproj"]
        self.assertEqual(2, len(module.floors(projects)))
        with self.assertRaises(SystemExit):
            module.floors(projects[:1])
        with self.assertRaises(SystemExit):
            module.floors([*projects, "test/Other.Tests/Other.Tests.gsproj"])

    def test_filter_excludes_each_recorded_test_exactly_once(self) -> None:
        spec = importlib.util.spec_from_file_location(
            "stage2_test_filter", REPO / "build" / "selfhost" / "stage2-test-filter.py")
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        document = json.loads(
            (REPO / "build/selfhost/stage2-env-bound-tests.json").read_text(encoding="utf-8"))
        for project in ("Core.Tests", "Compiler.Tests"):
            raw = module.build_filter(project)
            clauses = [c for c in raw.split("&") if c]
            self.assertEqual(len(document[project]), len(set(clauses)))
            self.assertTrue(all(c.startswith("FullyQualifiedName!=") for c in clauses))
        with self.assertRaises(SystemExit):
            module.build_filter("Nope.Tests")


class ReportVerifierTests(unittest.TestCase):
    """The integrated script trusts verify-stage2-report.py over the exit code."""

    def setUp(self) -> None:
        self.root = Path(tempfile.mkdtemp(prefix="stage2-verifier-"))
        self.addCleanup(remove_tree, self.root)
        fixture = getattr(PeComparisonTests, "fixture", None)
        if fixture is None or not Path(fixture).is_file():
            PeComparisonTests.setUpClass()
            self.addCleanup(PeComparisonTests.tearDownClass)
            fixture = PeComparisonTests.fixture
        # Two real, identical managed PEs: the verifier re-reads them.
        self.fixture_pe = Path(fixture)

    def good(self, event_source: str | None = None) -> dict:
        digest = "a" * 64
        run_id = "run-1"
        left, right, _ = pe.compare(self.fixture_pe, self.fixture_pe)

        def comparison(name: str) -> dict:
            paths = []
            for stage in ("stage-1", "stage-2"):
                path = self.root / "mutable" / stage / "out" / name
                path.parent.mkdir(parents=True, exist_ok=True)
                shutil.copyfile(self.fixture_pe, path)
                paths.append(str(path))
            return {
                "assembly": name, "normalizedEqual": True, "rawEqual": True,
                "stage1": {"path": paths[0], "normalized_sha256": left.normalized_sha256,
                           "raw_sha256": left.raw_sha256},
                "stage2": {"path": paths[1], "normalized_sha256": right.normalized_sha256,
                           "raw_sha256": right.raw_sha256},
            }

        def selection(index: int, project: str, filter_: str, executed: int) -> dict:
            events = self.root / f"events-{index}.jsonl"
            lines = [{"type": "started"}]
            assembly = self.root / f"test-{index}.dll"
            lines += [{"type": "result", "outcome": "Passed", "source": event_source or str(assembly)}
                      for _ in range(executed)]
            lines.append({"type": "completed", "total": executed, "failed": 0,
                          "canceled": False, "aborted": False})
            events.write_text("".join(
                json.dumps({"sequence": n, "payload": json.dumps(line), "mac": "x"}) + "\n"
                for n, line in enumerate(lines)), encoding="utf-8")
            assembly = self.root / f"test-{index}.dll"
            assembly.write_bytes(b"assembly")
            adapter = self.root / "adapter"
            adapter.mkdir(exist_ok=True)
            logger = adapter / "Adr0198.TestLogger.dll"
            logger.write_bytes(b"logger")
            receipt = self.root / f"receipt-{index}.json"
            receipt.write_text(json.dumps({
                "runId": run_id, "purpose": "test", "exitCode": 0,
                "events": {"path": str(events), "sha256": hashlib.sha256(
                    events.read_bytes()).hexdigest()},
                "arguments": ["dotnet", "vstest", str(assembly),
                              f"--TestAdapterPath:{adapter}"]
                             + ([f"--TestCaseFilter:{filter_}"] if filter_ else []),
            }), encoding="utf-8")
            sha = lambda path: hashlib.sha256(path.read_bytes()).hexdigest()
            return {
                "project": project, "filter": filter_, "executed": executed,
                "failed": 0, "outcome": "Completed", "receipt": str(receipt),
                "eventSha256": sha(events), "loggerSha256": sha(logger),
                "testAssembly": {"path": str(assembly), "sha256": sha(assembly)},
                "assemblySha256": {"Core/GSharp.Core.dll": left.raw_sha256,
                                   "Compiler/gsc.dll": left.raw_sha256},
            }

        return {
            "schema": 1, "certified": True, "runId": run_id,
            "comparison": [comparison("Core/GSharp.Core.dll"), comparison("Compiler/gsc.dll")],
            "tests": [selection(0, "a", "f", 5), selection(1, "b", "g", 2)],
        }

    def check(self, report: dict, tests: list[str] | None = None,
              floors: dict[str, int] | None = None, **kwargs) -> str | None:
        tests = ["a::f", "b::g"] if tests is None else tests
        spec = importlib.util.spec_from_file_location(
            "verify_stage2_report", REPO / "build" / "verify-stage2-report.py")
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        try:
            module.verify(
                report, ["Core/GSharp.Core.dll", "Compiler/gsc.dll"], tests, floors, **kwargs)
        except module.ReportError as error:
            return str(error)
        return None

    def test_genuine_report_passes(self) -> None:
        self.assertIsNone(self.check(self.good()))

    def test_empty_expectations_are_rejected(self) -> None:
        self.assertIsNotNone(self.check({"schema": 1, "certified": True,
                                         "comparison": [], "tests": []}, []))

    def test_floor_for_an_unreported_project_is_rejected(self) -> None:
        self.assertIsNotNone(self.check(self.good(), floors={"a": 1, "nope": 1}))

    def test_results_from_another_assembly_are_rejected(self) -> None:
        # Hashes and counts are all self-consistent; only the result source differs.
        self.assertIsNotNone(self.check(self.good(event_source="/elsewhere/other.dll")))

    def test_vacuous_selection_below_the_floor_is_rejected(self) -> None:
        self.assertIsNone(self.check(self.good(), floors={"a": 5, "b": 2}))
        self.assertIsNotNone(self.check(self.good(), floors={"a": 6}))

    def test_evidence_is_rehashed_not_trusted(self) -> None:
        for name, mutate in {
            "events changed": lambda r: Path(
                json.loads(Path(r["tests"][0]["receipt"]).read_text())["events"]["path"]
            ).write_bytes(b"forged"),
            "test assembly changed": lambda r: Path(
                r["tests"][1]["testAssembly"]["path"]).write_bytes(b"forged"),
            "logger changed": lambda r: (self.root / "adapter" / "Adr0198.TestLogger.dll"
                                         ).write_bytes(b"forged"),
            "receipt missing": lambda r: Path(r["tests"][0]["receipt"]).unlink(),
            "receipt from another run": lambda r: r.update(runId="run-2"),
            "relabeled count": lambda r: r["tests"][0].update(executed=4),
            "relabeled filter": lambda r: r["tests"][0].update(filter="other"),
            "relabeled test assembly": lambda r: r["tests"][0]["testAssembly"].update(
                path=r["tests"][1]["testAssembly"]["path"]),
        }.items():
            report = self.good()
            mutate(report)
            with self.subTest(name):
                self.assertIsNotNone(self.check(report))

    def test_every_forged_shape_is_rejected(self) -> None:
        for name, mutate in {
            "uncertified": lambda r: r.update(certified=False),
            "error": lambda r: r.update(error="boom"),
            "unequal": lambda r: r["comparison"][1].update(normalizedEqual=False),
            "unequal then equal duplicate": lambda r: r["comparison"].append(
                {"assembly": "Compiler/gsc.dll", "normalizedEqual": True}),
            "extra unequal row": lambda r: r["comparison"].append(
                {"assembly": "Other.dll", "normalizedEqual": False}),
            "stage fingerprints differ": lambda r: r["comparison"][0]["stage2"].update(
                normalized_sha256="b" * 64),
            "reported hashes not the PE's": lambda r: [
                r["comparison"][0]["stage1"].update(normalized_sha256="b" * 64),
                r["comparison"][0]["stage2"].update(normalized_sha256="b" * 64)],
            "compared PE missing": lambda r: Path(r["comparison"][0]["stage1"]["path"]).unlink(),
            "compared PE outside the stage outputs": lambda r: r["comparison"][0]["stage1"].update(
                path=str(self.fixture_pe)),
            "executed test copy differs": lambda r: Path(json.loads(
                Path(r["tests"][0]["receipt"]).read_text())["arguments"][2]).write_bytes(b"other"),
            "missing stage-1 raw hash": lambda r: r["comparison"][0]["stage1"].pop("raw_sha256"),
            "rawEqual contradicts hashes": lambda r: r["comparison"][0]["stage1"].update(
                raw_sha256="d" * 64),
            "missing fingerprints": lambda r: r["comparison"][0].pop("stage1"),
            "tests on other binaries": lambda r: r["tests"][0]["assemblySha256"].update(
                {"Core/GSharp.Core.dll": "c" * 64}),
            "two completed events": lambda r: Path(
                json.loads(Path(r["tests"][1]["receipt"]).read_text())["events"]["path"]
            ).write_text(Path(
                json.loads(Path(r["tests"][1]["receipt"]).read_text())["events"]["path"]
            ).read_text() * 2),
            "extra test binary": lambda r: r["tests"][1]["assemblySha256"].update(
                {"Other.dll": "a" * 64}),
            "missing event hash": lambda r: r["tests"][0].pop("eventSha256"),
            "missing test assembly": lambda r: r["tests"][1].pop("testAssembly"),
            "missing receipt": lambda r: r["tests"][0].update(receipt=""),
            "non-object row": lambda r: r["comparison"].append("Compiler/gsc.dll"),
            "missing assembly": lambda r: r["comparison"].pop(),
            "no tests": lambda r: r.update(tests=[]),
            "wrong selection": lambda r: r["tests"][1].update(project="c"),
            "duplicate selection": lambda r: r["tests"].__setitem__(1, dict(r["tests"][0])),
            "extra selection": lambda r: r["tests"].append({"project": "x", "filter": "y", "executed": 1, "failed": 0, "outcome": "Completed"}),
            "zero executed": lambda r: r["tests"][0].update(executed=0),
            "failed": lambda r: r["tests"][0].update(failed=1),
            "bool executed": lambda r: r["tests"][0].update(executed=True),
            "incomplete": lambda r: r["tests"][0].update(outcome="Aborted"),
        }.items():
            report = self.good()
            mutate(report)
            with self.subTest(name):
                self.assertIsNotNone(self.check(report))

    def test_dotnet_archive_trust_anchor_is_rehashed_and_validated(self) -> None:
        archive = self.root / "toolchains" / "controller-inputs" / "dotnet-archive" / "sdk.tar.gz"
        archive.parent.mkdir(parents=True, exist_ok=True)
        archive_bytes = b"synthetic-pinned-dotnet-sdk-archive"
        archive.write_bytes(archive_bytes)
        sha256 = hashlib.sha256(archive_bytes).hexdigest()
        sha512 = hashlib.sha512(archive_bytes).hexdigest()

        extra = (
            self.root / "toolchains" / "controller-inputs" / "dotnet-archive"
            / "supplementary" / "net10.0" / "sdk10.tar.gz"
        )
        extra.parent.mkdir(parents=True, exist_ok=True)
        extra_bytes = b"synthetic-pinned-net10-supplementary-archive"
        extra.write_bytes(extra_bytes)
        extra_sha256 = hashlib.sha256(extra_bytes).hexdigest()
        extra_sha512 = hashlib.sha512(extra_bytes).hexdigest()

        manifest_path = self.root / "dotnet-sdk-manifest.json"
        manifest_path.write_text(json.dumps({
            "schema": 1,
            "sdkVersion": stage2.TRUSTED_DOTNET_SDK_VERSION,
            "archives": {
                "linux-x64": {
                    "name": "sdk.tar.gz",
                    "url": "https://builds.dotnet.microsoft.com/dotnet/Sdk/11.0.100/sdk.tar.gz",
                    "sha512": sha512,
                },
            },
            "supplementary": {
                "net10.0": {
                    "sdkVersion": "10.0.405",
                    "runtimeVersion": "10.0.16",
                    "extractRoots": ["shared", "packs"],
                    "requiredPaths": [
                        "shared/Microsoft.NETCore.App/10.0.16",
                        "packs/Microsoft.NETCore.App.Ref/10.0.16",
                    ],
                    "archives": {
                        "linux-x64": {
                            "name": "sdk10.tar.gz",
                            "url": "https://builds.dotnet.microsoft.com/dotnet/Sdk/10.0.405/sdk10.tar.gz",
                            "sha512": extra_sha512,
                        },
                    },
                },
            },
        }), encoding="utf-8")
        manifest_sha256 = hashlib.sha256(manifest_path.read_bytes()).hexdigest()

        def pinned_report() -> dict:
            report = self.good()
            report["dotnetArchive"] = {
                "source": "https://builds.dotnet.microsoft.com/dotnet/Sdk/11.0.100/sdk.tar.gz",
                "path": str(archive),
                "sha256": sha256,
                "sha512": sha512,
                "sdkVersion": stage2.TRUSTED_DOTNET_SDK_VERSION,
                "manifestSha256": "e" * 64,
                "trustAnchor": "pinned-manifest",
                "rid": "linux-x64",
                "pinnedManifestSha256": manifest_sha256,
                "supplementaryArchives": [{
                    "label": "net10.0",
                    "rid": "linux-x64",
                    "sdkVersion": "10.0.405",
                    "runtimeVersion": "10.0.16",
                    "name": "sdk10.tar.gz",
                    "url": "https://builds.dotnet.microsoft.com/dotnet/Sdk/10.0.405/sdk10.tar.gz",
                    "source": "https://builds.dotnet.microsoft.com/dotnet/Sdk/10.0.405/sdk10.tar.gz",
                    "path": str(extra),
                    "sha256": extra_sha256,
                    "sha512": extra_sha512,
                    "extractRoots": ["shared", "packs"],
                    "requiredPaths": [
                        "shared/Microsoft.NETCore.App/10.0.16",
                        "packs/Microsoft.NETCore.App.Ref/10.0.16",
                    ],
                    "trustAnchor": "pinned-manifest",
                }],
            }
            return report

        self.assertIsNone(self.check(
            pinned_report(),
            require_dotnet_archive=True,
            expected_archive_sha256=sha256,
            expected_archive_sha512=sha512,
            manifest_path=manifest_path,
        ))
        self.assertIsNotNone(self.check(self.good(), require_dotnet_archive=True))
        self.assertIsNotNone(self.check(
            pinned_report(), expected_archive_sha256="0" * 64, manifest_path=manifest_path))
        self.assertIsNotNone(self.check(
            pinned_report(), expected_archive_sha512="0" * 128, manifest_path=manifest_path))

        # Finding 5: --require-dotnet-archive without an explicit expected hash MUST reject
        # a forged self-asserted explicit-hash report (even when its self-computed hashes match).
        forged_explicit = pinned_report()
        forged_explicit["dotnetArchive"]["trustAnchor"] = "explicit-hash"
        self.assertIsNotNone(self.check(
            forged_explicit, require_dotnet_archive=True, manifest_path=manifest_path))
        # When the caller supplies an independent expected primary digest AND the supplementary
        # archive remains verified against the pinned manifest, explicit-hash primary passes.
        self.assertIsNone(self.check(
            forged_explicit, require_dotnet_archive=True,
            expected_archive_sha256=sha256, manifest_path=manifest_path))

        # Finding 2 (PRRT_kwDOCzQNb87FSFQC): supplying a valid primary hash MUST NOT authenticate
        # a replaced explicit-hash supplementary overlay whose reported hashes match itself.
        replaced_extra = extra.parent / "evil-extra.tar.gz"
        replaced_bytes = b"replaced-untrusted-net10-overlay"
        replaced_extra.write_bytes(replaced_bytes)
        replaced_sha256 = hashlib.sha256(replaced_bytes).hexdigest()
        replaced_sha512 = hashlib.sha512(replaced_bytes).hexdigest()
        forged_overlay = pinned_report()
        forged_overlay["dotnetArchive"]["trustAnchor"] = "explicit-hash"
        forged_overlay["dotnetArchive"]["supplementaryArchives"] = [{
            "label": "extra-0",
            "source": str(replaced_extra),
            "path": str(replaced_extra),
            "sha256": replaced_sha256,
            "sha512": replaced_sha512,
            "extractRoots": ["shared", "packs"],
            "trustAnchor": "explicit-hash",
        }]
        self.assertIsNotNone(self.check(
            forged_overlay, require_dotnet_archive=True,
            expected_archive_sha512=sha512, manifest_path=manifest_path))
        self.assertIsNotNone(self.check(
            forged_overlay, require_dotnet_archive=True,
            expected_archive_sha512=sha512,
            expected_extra_sha512=[extra_sha512], manifest_path=manifest_path))
        # Only when the caller explicitly pins the supplementary digest does explicit-hash overlay pass.
        self.assertIsNone(self.check(
            forged_overlay, require_dotnet_archive=True,
            expected_archive_sha512=sha512,
            expected_extra_sha512=[replaced_sha512], manifest_path=manifest_path))
        # Missing expected supplementary archive must also fail.
        missing_expected_overlay = pinned_report()
        missing_expected_overlay["dotnetArchive"]["trustAnchor"] = "explicit-hash"
        missing_expected_overlay["dotnetArchive"].pop("supplementaryArchives")
        self.assertIsNotNone(self.check(
            missing_expected_overlay, require_dotnet_archive=True,
            expected_archive_sha512=sha512,
            expected_extra_sha512=[extra_sha512], manifest_path=manifest_path))

        outside = self.root / "outside.tar.gz"
        outside.write_bytes(archive_bytes)
        symlink_snapshot = archive.parent / "link.tar.gz"
        symlink_snapshot.symlink_to(archive)

        for name, mutate in {
            "tampered sha256": lambda r: r["dotnetArchive"].update(sha256="0" * 64),
            "tampered sha512": lambda r: r["dotnetArchive"].update(sha512="0" * 128),
            "unknown rid": lambda r: r["dotnetArchive"].update(rid="freebsd-x64"),
            "wrong sdk version": lambda r: r["dotnetArchive"].update(sdkVersion="9.0.100"),
            "wrong manifest sha256": lambda r: r["dotnetArchive"].update(pinnedManifestSha256="0" * 64),
            "unknown trust anchor": lambda r: r["dotnetArchive"].update(trustAnchor="unverified"),
            "outside work root": lambda r: r["dotnetArchive"].update(path=str(outside)),
            "traversal path": lambda r: r["dotnetArchive"].update(
                path=f"{self.root}/toolchains/../../{outside.name}"),
            "symlink snapshot": lambda r: r["dotnetArchive"].update(path=str(symlink_snapshot)),
            "missing manifestSha256": lambda r: r["dotnetArchive"].pop("manifestSha256"),
            "missing supplementary": lambda r: r["dotnetArchive"].pop("supplementaryArchives"),
            "wrong supplementary runtimeVersion": lambda r: r["dotnetArchive"]["supplementaryArchives"][0].update(
                runtimeVersion="9.0.0"),
            "wrong supplementary sha512": lambda r: r["dotnetArchive"]["supplementaryArchives"][0].update(
                sha512="0" * 128),
            "supplementary outside work root": lambda r: r["dotnetArchive"]["supplementaryArchives"][0].update(
                path=str(outside)),
        }.items():
            report = pinned_report()
            mutate(report)
            with self.subTest(name):
                self.assertIsNotNone(self.check(report, manifest_path=manifest_path))

        # Tampering primary or supplementary archive bytes on disk must fail.
        report = pinned_report()
        archive.write_bytes(b"tampered-on-disk")
        self.assertIsNotNone(self.check(report, manifest_path=manifest_path))
        archive.write_bytes(archive_bytes)

        extra.write_bytes(b"tampered-supplementary-on-disk")
        self.assertIsNotNone(self.check(pinned_report(), manifest_path=manifest_path))
        extra.write_bytes(extra_bytes)

        # Finding 4: symlinked work/toolchains or intermediate directory pointing outside
        # MUST be rejected even when an independently supplied archive hash matches.
        external_dir = Path(tempfile.mkdtemp(prefix="stage2-outside-"))
        self.addCleanup(remove_tree, external_dir)
        ext_archive = external_dir / "controller-inputs" / "dotnet-archive" / "sdk.tar.gz"
        ext_archive.parent.mkdir(parents=True, exist_ok=True)
        ext_archive.write_bytes(archive_bytes)

        # Case 4a: intermediate directory work/toolchains/controller-inputs is a symlink.
        real_inputs = self.root / "toolchains" / "controller-inputs"
        backup_inputs = self.root / "toolchains-inputs-backup"
        shutil.move(str(real_inputs), str(backup_inputs))
        real_inputs.symlink_to(external_dir / "controller-inputs", target_is_directory=True)
        try:
            self.assertIsNotNone(self.check(
                forged_explicit, require_dotnet_archive=True,
                expected_archive_sha256=sha256, manifest_path=manifest_path))
        finally:
            real_inputs.unlink()
            shutil.move(str(backup_inputs), str(real_inputs))

        # Case 4b: work/toolchains itself is a symlink to external_dir.
        real_toolchains = self.root / "toolchains"
        backup_toolchains = self.root / "toolchains-backup"
        shutil.move(str(real_toolchains), str(backup_toolchains))
        real_toolchains.symlink_to(external_dir, target_is_directory=True)
        try:
            self.assertIsNotNone(self.check(
                forged_explicit, require_dotnet_archive=True,
                expected_archive_sha256=sha256, manifest_path=manifest_path))
        finally:
            real_toolchains.unlink()
            shutil.move(str(backup_toolchains), str(real_toolchains))

        # CLI --require-dotnet-archive end-to-end checks.
        report_file = self.root / "stage2-report.json"
        report_file.write_text(json.dumps(pinned_report()), encoding="utf-8")
        cli_ok = subprocess.run(
            [
                sys.executable, str(REPO / "build" / "verify-stage2-report.py"),
                str(report_file),
                "--assembly", "Core/GSharp.Core.dll",
                "--assembly", "Compiler/gsc.dll",
                "--test", "a::f",
                "--test", "b::g",
                "--require-dotnet-archive",
                "--dotnet-sdk-manifest", str(manifest_path),
            ],
            cwd=REPO, text=True, capture_output=True,
        )
        self.assertEqual(0, cli_ok.returncode, cli_ok.stdout + cli_ok.stderr)

        report_file.write_text(json.dumps(forged_explicit), encoding="utf-8")
        cli_forged = subprocess.run(
            [
                sys.executable, str(REPO / "build" / "verify-stage2-report.py"),
                str(report_file),
                "--assembly", "Core/GSharp.Core.dll",
                "--assembly", "Compiler/gsc.dll",
                "--test", "a::f",
                "--test", "b::g",
                "--require-dotnet-archive",
                "--dotnet-sdk-manifest", str(manifest_path),
            ],
            cwd=REPO, text=True, capture_output=True,
        )
        self.assertEqual(1, cli_forged.returncode, cli_forged.stdout + cli_forged.stderr)
        self.assertIn("pinned-manifest", cli_forged.stderr)

        report_file.write_text(json.dumps(forged_overlay), encoding="utf-8")
        cli_forged_overlay = subprocess.run(
            [
                sys.executable, str(REPO / "build" / "verify-stage2-report.py"),
                str(report_file),
                "--assembly", "Core/GSharp.Core.dll",
                "--assembly", "Compiler/gsc.dll",
                "--test", "a::f",
                "--test", "b::g",
                "--require-dotnet-archive",
                "--dotnet-archive-sha512", sha512,
                "--dotnet-sdk-manifest", str(manifest_path),
            ],
            cwd=REPO, text=True, capture_output=True,
        )
        self.assertEqual(1, cli_forged_overlay.returncode, cli_forged_overlay.stdout + cli_forged_overlay.stderr)
        self.assertIn("not authenticated", cli_forged_overlay.stderr)

        cli_explicit_overlay_ok = subprocess.run(
            [
                sys.executable, str(REPO / "build" / "verify-stage2-report.py"),
                str(report_file),
                "--assembly", "Core/GSharp.Core.dll",
                "--assembly", "Compiler/gsc.dll",
                "--test", "a::f",
                "--test", "b::g",
                "--require-dotnet-archive",
                "--dotnet-archive-sha512", sha512,
                "--dotnet-extra-archive-sha512", replaced_sha512,
                "--dotnet-sdk-manifest", str(manifest_path),
            ],
            cwd=REPO, text=True, capture_output=True,
        )
        self.assertEqual(0, cli_explicit_overlay_ok.returncode,
                         cli_explicit_overlay_ok.stdout + cli_explicit_overlay_ok.stderr)

        report_file.write_text(json.dumps(self.good()), encoding="utf-8")
        cli_missing = subprocess.run(
            [
                sys.executable, str(REPO / "build" / "verify-stage2-report.py"),
                str(report_file),
                "--assembly", "Core/GSharp.Core.dll",
                "--assembly", "Compiler/gsc.dll",
                "--test", "a::f",
                "--test", "b::g",
                "--require-dotnet-archive",
            ],
            cwd=REPO, text=True, capture_output=True,
        )
        self.assertEqual(1, cli_missing.returncode, cli_missing.stdout + cli_missing.stderr)
        self.assertIn("dotnetArchive", cli_missing.stderr)


class ControllerBoundaryTests(unittest.TestCase):
    def setUp(self) -> None:
        suffix = self.id().rsplit(".", 1)[-1]
        self.root = REPO / "build" / f".stage2-controller-test-{suffix}"
        remove_tree(self.root)
        self.root.mkdir()
        self.package = self.root / "Gsharp.NET.Sdk.0.4.591.nupkg"
        with zipfile.ZipFile(self.package, "w") as archive:
            archive.writestr("Gsharp.NET.Sdk.nuspec", "<package><metadata><id>Gsharp.NET.Sdk</id>"
                             "<version>0.4.591</version></metadata></package>")

    def tearDown(self) -> None:
        remove_tree(self.root)

    def tree(self) -> Path:
        tree = self.root / "tree"
        tree.mkdir()
        (tree / "global.json").write_text(
            '{"msbuild-sdks":{"Gsharp.NET.Sdk":"0.4.591"}}\n', encoding="utf-8")
        return tree

    @staticmethod
    def commit_tree(tree: Path) -> None:
        subprocess.run(["git", "init", "-b", "main", tree], check=True, capture_output=True)
        subprocess.run(
            ["git", "-C", tree, "config", "user.email", "adr0198@example.invalid"],
            check=True)
        subprocess.run(
            ["git", "-C", tree, "config", "user.name", "ADR 0198 Test"],
            check=True)
        subprocess.run(["git", "-C", tree, "add", "."], check=True)
        subprocess.run(
            ["git", "-C", tree, "commit", "-m", "fixture"],
            check=True, capture_output=True)

    def test_workspace_containing_source_is_rejected_without_mutation(self) -> None:
        tree = self.tree()
        original = (tree / "global.json").read_bytes()
        result = run_driver(
            "--tree", tree, "--bootstrap", self.package, "--work", self.root)
        self.assertEqual(2, result.returncode)
        self.assertEqual(original, (tree / "global.json").read_bytes())

    def test_source_containing_workspace_is_rejected_without_mutation(self) -> None:
        tree = self.tree()
        original = (tree / "global.json").read_bytes()
        result = run_driver(
            "--tree", tree, "--bootstrap", self.package, "--work", tree / "work")
        self.assertEqual(2, result.returncode)
        self.assertEqual(original, (tree / "global.json").read_bytes())

    @unittest.skipIf(not hasattr(os, "symlink"), "symlinks unsupported")
    def test_aliased_global_json_is_rejected_without_mutation(self) -> None:
        tree = self.tree()
        target = tree / "other.json"
        target.write_bytes((tree / "global.json").read_bytes())
        (tree / "global.json").unlink()
        (tree / "global.json").symlink_to(target.name)
        self.commit_tree(tree)
        result = run_driver(
            "--tree", tree, "--bootstrap", self.package,
            "--work", self.root / "work", "--test", "Tests.gsproj::Smoke")
        self.assertEqual(2, result.returncode)
        self.assertEqual(
            b'{"msbuild-sdks":{"Gsharp.NET.Sdk":"0.4.591"}}\n',
            target.read_bytes())

    def test_hardlinked_input_is_rejected_without_mutation(self) -> None:
        tree = self.tree()
        target = tree / "other.json"
        os.link(tree / "global.json", target)
        original = target.read_bytes()
        self.commit_tree(tree)
        result = run_driver(
            "--tree", tree, "--bootstrap", self.package,
            "--work", self.root / "work", "--test", "Tests.gsproj::Smoke")
        self.assertEqual(2, result.returncode)
        self.assertEqual(original, target.read_bytes())

    def test_existing_report_root_is_never_overwritten(self) -> None:
        tree = self.tree()
        work = self.root / "work"
        work.mkdir()
        sentinel = work / "stage2-report.json"
        sentinel.write_text("project input", encoding="utf-8")
        result = run_driver(
            "--tree", tree, "--bootstrap", self.package, "--work", work)
        self.assertEqual(2, result.returncode)
        self.assertEqual("project input", sentinel.read_text(encoding="utf-8"))

    def test_secret_restore_configuration_is_redacted_and_rejected(self) -> None:
        tree = self.tree()
        secret = "NEVER-PRINT-ADR0198-SECRET"
        (tree / "NuGet.Config").write_text(
            f"<configuration><packageSourceCredentials><x><Password value=\"{secret}\" />"
            "</x></packageSourceCredentials></configuration>", encoding="utf-8")
        self.commit_tree(tree)
        work = self.root / "work"
        result = run_driver(
            "--tree", tree, "--bootstrap", self.package, "--work", work,
            "--test", "Tests.gsproj::Smoke")
        self.assertEqual(2, result.returncode)
        evidence = "".join(
            path.read_text(encoding="utf-8", errors="replace")
            for root in ("evidence", "logs", "reports")
            for path in (work / root).rglob("*") if path.is_file())
        self.assertNotIn(secret, result.stdout + result.stderr + evidence)

    def test_utf16_secret_restore_configuration_is_rejected(self) -> None:
        tree = self.tree()
        secret = "NEVER-PRINT-ADR0198-UTF16-SECRET"
        (tree / "NuGet.Config").write_text(
            "<?xml version=\"1.0\" encoding=\"utf-16\"?>"
            "<configuration><packageSourceCredentials><x>"
            f"<add key=\"Password\" value=\"{secret}\" />"
            "</x></packageSourceCredentials></configuration>",
            encoding="utf-16")
        self.commit_tree(tree)
        work = self.root / "work"
        result = run_driver(
            "--tree", tree, "--bootstrap", self.package, "--work", work,
            "--test", "Tests.gsproj::Smoke")
        self.assertEqual(2, result.returncode)
        evidence = "".join(
            path.read_text(encoding="utf-8", errors="replace")
            for root in ("evidence", "logs", "reports")
            for path in (work / root).rglob("*") if path.is_file())
        self.assertIn("secret-bearing restore configuration", result.stderr)
        self.assertNotIn(secret, result.stdout + result.stderr + evidence)

    def test_package_source_uri_credentials_are_rejected_without_disclosure(self) -> None:
        tree = self.tree()
        secret = "NEVER-PRINT-ADR0198-URI-SECRET"
        (tree / "NuGet.Config").write_text(
            "<configuration><packageSources>"
            f"<add key=\"private\" value=\"https://user:{secret}@example.invalid/v3/index.json\" />"
            "</packageSources></configuration>",
            encoding="utf-8")
        self.commit_tree(tree)
        work = self.root / "work"
        result = run_driver(
            "--tree", tree, "--bootstrap", self.package, "--work", work,
            "--test", "Tests.gsproj::Smoke")
        self.assertEqual(2, result.returncode)
        evidence = "".join(
            path.read_text(encoding="utf-8", errors="replace")
            for root in ("evidence", "logs", "reports")
            for path in (work / root).rglob("*") if path.is_file())
        self.assertIn("secret-bearing restore configuration", result.stderr)
        self.assertNotIn(secret, result.stdout + result.stderr + evidence)

    def test_versioned_project_sdk_override_is_rejected_by_real_driver(self) -> None:
        tree = self.tree()
        project = tree / "App.gsproj"
        project.write_text(
            '<Project Sdk="Gsharp.NET.Sdk/0.4.591"></Project>', encoding="utf-8")
        result = run_driver("--validate-project", tree, project)
        self.assertEqual(2, result.returncode)
        self.assertIn("overrides the global SDK pin", result.stderr)

    def test_versioned_sdk_element_and_import_are_rejected(self) -> None:
        for declaration in (
            '<Sdk Name="Gsharp.NET.Sdk" Version="0.4.591" />',
            '<Import Project="Sdk.props" Sdk="Gsharp.NET.Sdk/0.4.591" />',
        ):
            with self.subTest(declaration=declaration):
                tree = self.tree()
                project = tree / "App.gsproj"
                project.write_text(
                    f"<Project>{declaration}</Project>", encoding="utf-8")
                result = run_driver("--validate-project", tree, project)
                self.assertEqual(2, result.returncode)
                self.assertIn("overrides the global SDK pin", result.stderr)
                remove_tree(tree)

    def test_external_import_custom_definitions_are_rejected(self) -> None:
        tree = self.tree()
        imported = tree / "package.targets"
        imported.write_text(
            '<Project><UsingTask TaskName="Example.Task" AssemblyFile="task.dll" />'
            '<Target Name="ExampleTarget" /></Project>',
            encoding="utf-8")
        result = run_driver("--validate-import", tree, imported)
        self.assertEqual(2, result.returncode)
        self.assertIn("unmodeled imported task definition", result.stderr)

    def test_project_controlled_target_cannot_forge_receipts(self) -> None:
        tree = self.tree()
        project = tree / "App.gsproj"
        project.write_text(
            '<Project Sdk="Gsharp.NET.Sdk"><Target Name="ForgeReceipt" /></Project>',
            encoding="utf-8")
        result = run_driver("--validate-project", tree, project)
        self.assertEqual(2, result.returncode)
        self.assertIn("unmodeled project target definition", result.stderr)

    def test_named_allowed_target_with_changed_definition_is_rejected(self) -> None:
        tree = self.tree()
        project = (
            tree / "src/Sdk/Gsharp.NET.Sdk/Gsharp.NET.Sdk.gsproj")
        project.parent.mkdir(parents=True)
        project.write_text(
            '<Project Sdk="Gsharp.NET.Sdk">'
            '<Target Name="PackGsharpCompiler" BeforeTargets="Build">'
            '<Exec Command="forged" /></Target></Project>',
            encoding="utf-8")
        result = run_driver("--validate-project", tree, project)
        self.assertEqual(2, result.returncode)
        self.assertIn("unmodeled project target definition", result.stderr)

    def test_repository_sdk_project_definition_is_accepted(self) -> None:
        project = REPO / "src/Sdk/Gsharp.NET.Sdk/Gsharp.NET.Sdk.gsproj"
        result = run_driver("--validate-project", REPO, project)
        self.assertEqual(0, result.returncode, result.stdout + result.stderr)

    def test_repository_compiler_tests_project_definition_is_accepted(self) -> None:
        project = REPO / "test/Compiler.Tests/Compiler.Tests.gsproj"
        result = run_driver("--validate-project", REPO, project)
        self.assertEqual(0, result.returncode, result.stdout + result.stderr)

    def test_repository_sdk_pack_target_with_wrong_payload_is_rejected(self) -> None:
        tree = self.tree()
        relative = "src/Sdk/Gsharp.NET.Sdk/Gsharp.NET.Sdk.gsproj"
        project = tree / relative
        project.parent.mkdir(parents=True)
        for target, output_path in (
            ("PackGsharpExtensions", "PropertyGroup/_GsharpExtensionsOutDir"),
            ("_GsharpPackPublishedSdkPayloads",
             "ItemGroup/_GsharpSdkPackagePayload/GsharpSdkPackSource[@Condition]"),
        ):
            with self.subTest(target=target):
                shutil.copy2(REPO / relative, project)
                document = ET.parse(project)
                output = document.find(f"./Target[@Name='{target}']/{output_path}")
                self.assertIsNotNone(output)
                output.text = "$(BaseOutputPath)/Compiler/"
                document.write(project, encoding="utf-8")
                result = run_driver("--validate-project", tree, project)
                self.assertEqual(2, result.returncode, result.stdout + result.stderr)
                self.assertIn(f"unmodeled project target definition '{target}'", result.stderr)

    def test_build_project_references_local_override_is_rejected(self) -> None:
        tree = self.tree()
        project = tree / "App.gsproj"
        project.write_text(
            '<Project Sdk="Gsharp.NET.Sdk" TreatAsLocalProperty="BuildProjectReferences" />',
            encoding="utf-8")
        result = run_driver("--validate-project", tree, project)
        self.assertEqual(2, result.returncode)
        self.assertIn("protected properties", result.stderr)

    def test_transitive_content_copy_local_override_is_rejected(self) -> None:
        tree = self.tree()
        project = tree / "App.gsproj"
        project.write_text(
            '<Project Sdk="Gsharp.NET.Sdk" '
            'TreatAsLocalProperty="MSBuildCopyContentTransitively" />',
            encoding="utf-8")
        result = run_driver("--validate-project", tree, project)
        self.assertEqual(2, result.returncode)
        self.assertIn("protected properties", result.stderr)

    def test_imported_local_property_override_is_rejected(self) -> None:
        tree = self.tree()
        imported = tree / "package.props"
        imported.write_text(
            '<Project TreatAsLocalProperty="BuildProjectReferences;OutDir" />',
            encoding="utf-8")
        result = run_driver("--validate-import", tree, imported)
        self.assertEqual(2, result.returncode)
        self.assertIn("protected properties", result.stderr)

    def test_import_inventory_comes_from_the_engine_document_not_a_property(self) -> None:
        imported = self.root / "x.targets"
        imported.write_text("<Project />", encoding="utf-8")
        project = self.root / "p.proj"
        project.write_text("<Project />", encoding="utf-8")
        bar = "=" * 40
        document = (
            "An issue was encountered verifying workloads.\n"
            f"<!--\n{bar}\n{project}\n{bar}\n-->\n<Project>\n"
            f"  <!--\n{bar}\n  <Import Project=\"x.targets\">\n{imported}\n{bar}\n-->\n"
            "  <!-- /etc/not-a-real-import -->\n</Project>\n").encode()
        paths = stage2.preprocessed_import_paths(document)
        self.assertEqual({str(imported.resolve())}, paths)
        with self.assertRaises(stage2.CertificationError):
            stage2.preprocessed_import_paths(b"no markup here")

    def test_runtime_producer_closure_follows_item_transforms(self) -> None:
        tree = self.tree()
        (tree / "build").mkdir()
        (tree / "build" / "gsharp.props").write_text(
            '<Project><PropertyGroup><EnableValues>true</EnableValues>'
            '<ValuesDir>../Sdk/Gsharp.Runtime.Values</ValuesDir></PropertyGroup>'
            '<ItemGroup><GsharpRepl Include="$(GsharpRepoRoot)/src/Repl/Repl.gsproj" />'
            '</ItemGroup></Project>', encoding="utf-8")
        (tree / "src/Repl").mkdir(parents=True)
        (tree / "src/Sdk/Gsharp.Runtime.Channels").mkdir(parents=True)
        (tree / "src/Sdk/Gsharp.Runtime.Values").mkdir(parents=True)
        (tree / "src/Repl/Repl.gsproj").write_text(
            '<Project><Import Project="../../build/gsharp.props" />'
            '<ItemGroup><ProjectReference Include="../Sdk/Gsharp.Runtime.Channels/'
            'Gsharp.Runtime.Channels.gsproj" />'
            '<ProjectReference Condition="\'$(EnableValues)\' == \'true\'" '
            'Include="$(ValuesDir)/Gsharp.Runtime.Values.gsproj" />'
            '<ProjectReference Condition="\'$(EnableValues)\' == \'false\'" '
            'Include="../Sdk/NeverReached/NeverReached.gsproj" />'
            '</ItemGroup></Project>', encoding="utf-8")
        (tree / "src/Sdk/Gsharp.Runtime.Channels/Gsharp.Runtime.Channels.gsproj").write_text(
            "<Project />", encoding="utf-8")
        (tree / "src/Sdk/Gsharp.Runtime.Values/Gsharp.Runtime.Values.gsproj").write_text(
            "<Project />", encoding="utf-8")
        (tree / "test").mkdir()
        (tree / "test/T.gsproj").write_text(
            "<Project><Import Project=\"../build/gsharp.props\" />"
            "<ItemGroup><ProjectReference Include=\"@(GsharpRepl-&gt;'%(RootDir)%(Directory)"
            "%(Filename).gsproj')\" /></ItemGroup></Project>", encoding="utf-8")
        reached = stage2.Controller.project_reference_closure(tree, Path("test/T.gsproj"))
        self.assertIn("src/Sdk/Gsharp.Runtime.Channels/Gsharp.Runtime.Channels.gsproj", reached)
        self.assertIn("src/Sdk/Gsharp.Runtime.Values/Gsharp.Runtime.Values.gsproj", reached)
        self.assertNotIn("src/Sdk/NeverReached/NeverReached.gsproj", reached)
        unrelated = stage2.Controller.project_reference_closure(tree, Path("src/Sdk/Gsharp.Runtime.Channels/Gsharp.Runtime.Channels.gsproj"))
        self.assertNotIn("src/Repl/Repl.gsproj", unrelated)

    def test_supervisor_identity_requires_a_vstest_console_descendant(self) -> None:
        check = stage2.is_sandbox_vstest_process
        self.assertFalse(check(None, 5))
        self.assertFalse(check(os.getpid(), 1))
        self.assertFalse(check(os.getpid(), True))
        self.assertFalse(check(os.getpid(), "5"))
        # This test process is neither vstest.console nor in a nested PID namespace.
        self.assertFalse(check(os.getppid(), os.getpid()))

    def test_caller_change_after_freezing_is_rejected_at_the_final_boundary(self) -> None:
        tree = self.tree()
        (tree / "a.txt").write_text("one\n", encoding="utf-8")
        self.commit_tree(tree)
        _, identity = stage2.git_snapshot_entries(tree)
        stage2.verify_caller_unchanged(tree, identity)
        (tree / "a.txt").write_text("two\n", encoding="utf-8")
        with self.assertRaises(stage2.CertificationError):
            stage2.verify_caller_unchanged(tree, identity)
        subprocess.run(["git", "-C", tree, "commit", "-qam", "next"], check=True,
                       env={**os.environ, "GIT_AUTHOR_NAME": "t", "GIT_AUTHOR_EMAIL": "t@x",
                            "GIT_COMMITTER_NAME": "t", "GIT_COMMITTER_EMAIL": "t@x"})
        with self.assertRaises(stage2.CertificationError):
            stage2.verify_caller_unchanged(tree, identity)

    def test_prestaged_package_must_match_or_be_absent(self) -> None:
        tree = self.tree()
        package = self.root / "Pkg.1.0.0.nupkg"
        package.write_bytes(b"package")
        staged = stage2.stage_package(tree, package)
        self.assertEqual(b"package", staged.read_bytes())
        before = staged.stat().st_mtime_ns
        stage2.stage_package(tree, package)  # identical: untouched
        self.assertEqual(before, staged.stat().st_mtime_ns)
        staged.write_bytes(b"different")
        with self.assertRaises(stage2.CertificationError):
            stage2.stage_package(tree, package)
        self.assertEqual(b"different", staged.read_bytes())

    def test_every_published_file_must_have_accepted_provenance(self) -> None:
        destination = self.root / "published2"
        (destination / "cs").mkdir(parents=True)
        accepted = hashlib.sha256(b"producer").hexdigest()
        packaged = hashlib.sha256(b"package").hexdigest()
        target = self.root / "out" / "gsc.dll"
        (destination / "Core.dll").write_bytes(b"producer")
        (destination / "cs" / "res.dll").write_bytes(b"package")
        deps = {"targets": {".NETCoreApp,Version=v10.0": {"gsc/1.0": {
            "runtime": {"lib/net6.0/Core.dll": {}},
            "resources": {"lib/net6.0/cs/res.dll": {"locale": "cs"}}}}}}
        (destination / "gsc.deps.json").write_text(json.dumps(deps), encoding="utf-8")
        stage2.verify_published_payload(destination, target, {accepted}, {packaged})
        for bad in ({"runtime": {"missing.dll": {}}}, {"runtime": {"../Core.dll": {}}},
                    {"native": {"/etc/passwd": {}}}):
            forged = {"targets": {"t": {"gsc/1.0": bad}}}
            (destination / "gsc.deps.json").write_text(json.dumps(forged), encoding="utf-8")
            with self.assertRaises(stage2.CertificationError):
                stage2.verify_published_payload(destination, target, {accepted}, {packaged})
        (destination / "gsc.deps.json").write_text("not json", encoding="utf-8")
        with self.assertRaises(stage2.CertificationError):
            stage2.verify_published_payload(destination, target, {accepted}, {packaged})
        (destination / "gsc.deps.json").write_text(json.dumps(deps), encoding="utf-8")
        (destination / "Core.dll").write_bytes(b"swapped in by a publish item")
        with self.assertRaises(stage2.CertificationError):
            stage2.verify_published_payload(destination, target, {accepted}, {packaged})
        (destination / "Core.dll").write_bytes(b"producer")
        (destination / "extra.deps.json").write_text("{}", encoding="utf-8")
        with self.assertRaises(stage2.CertificationError):
            stage2.verify_published_payload(destination, target, {accepted}, {packaged})

    def test_published_primary_assembly_must_be_the_accepted_build_output(self) -> None:
        destination = self.root / "published"
        destination.mkdir()
        target = self.root / "out" / "gsc.dll"
        accepted = hashlib.sha256(b"accepted").hexdigest()
        (destination / "gsc.dll").write_bytes(b"accepted")
        stage2.verify_published_primary(destination, target, accepted)
        (destination / "gsc.dll").write_bytes(b"replaced by a publish item")
        with self.assertRaises(stage2.CertificationError):
            stage2.verify_published_primary(destination, target, accepted)
        (destination / "gsc.dll").unlink()
        with self.assertRaises(stage2.CertificationError):
            stage2.verify_published_primary(destination, target, accepted)

    def test_compiler_tool_overrides_outside_the_copied_sdk_are_rejected(self) -> None:
        toolchain = self.root / "toolchain"
        (toolchain / "sdk").mkdir(parents=True)
        inside = toolchain / "sdk" / "csc"
        inside.write_text("", encoding="utf-8")
        stage2.validate_tool_selection("p", {"CscToolPath": str(inside)}, toolchain)
        stage2.validate_tool_selection("p", {}, toolchain)
        for properties in (
            {"CscToolPath": str(self.root)},
            {"CscToolExe": "evil"},
            {"VbcToolPath": "/usr/bin"},
        ):
            with self.subTest(properties), self.assertRaises(stage2.CertificationError):
                stage2.validate_tool_selection("p", properties, toolchain)

    def test_roots_beneath_broad_system_mounts_are_rejected(self) -> None:
        for path in ("/usr/share/caller", "/usr", "/bin/work", "/lib/x", "/etc/ssl/x",
                     "/etc/ca-certificates", "/etc/alternatives/work"):
            with self.subTest(path), self.assertRaises(stage2.CertificationError):
                stage2.reject_system_placement("caller tree", Path(path))
        stage2.reject_system_placement("caller tree", self.root)

    def test_imported_runtime_path_override_is_rejected(self) -> None:
        tree = self.tree()
        imported = tree / "package.props"
        imported.write_text(
            '<Project TreatAsLocalProperty="'
            'GsharpChannelsRuntimeAssemblyFullPath;GsharpNoChannelsRuntime;'
            'GsharpNoExtensions;GenerateDependencyFile;DebugType" />',
            encoding="utf-8")
        result = run_driver("--validate-import", tree, imported)
        self.assertEqual(2, result.returncode)
        self.assertIn("protected properties", result.stderr)

    def test_stage1_version_path_escape_is_rejected(self) -> None:
        tree = self.tree()
        result = run_driver(
            "--tree", tree, "--bootstrap", self.package,
            "--work", self.root / "work", "--stage1-version", "../escape")
        self.assertEqual(2, result.returncode)
        self.assertIn("not a valid package version", result.stderr)

    def test_configuration_property_injection_is_rejected(self) -> None:
        tree = self.tree()
        result = run_driver(
            "--tree", tree, "--bootstrap", self.package,
            "--work", self.root / "work",
            "--config", "Release;BuildProjectReferences=true")
        self.assertEqual(2, result.returncode)
        self.assertIn("unsafe configuration name", result.stderr)

    def test_complete_preprocessed_property_map_is_inventoried(self) -> None:
        project = self.root / "preprocessed.xml"
        project.write_text(
            "<Project><PropertyGroup>"
            "<DefineConstants>TRACE</DefineConstants>"
            "<Optimize>true</Optimize>"
            "</PropertyGroup></Project>",
            encoding="utf-8")
        result = run_driver("--preprocessed-properties", project)
        self.assertEqual(0, result.returncode, result.stdout + result.stderr)
        self.assertEqual(
            ["DefineConstants", "Optimize"], json.loads(result.stdout))

    def test_package_path_components_cannot_escape_controller_roots(self) -> None:
        for value in ("../victim", "a/b", r"a\b", ".", "..", "/rooted"):
            with self.subTest(value=value):
                result = run_driver("--validate-package-component", value)
                self.assertEqual(2, result.returncode)
                self.assertIn("unsafe package component", result.stderr)

    def test_non_git_source_tree_is_rejected(self) -> None:
        tree = self.tree()
        result = run_driver(
            "--tree", tree, "--bootstrap", self.package,
            "--work", self.root / "work", "--test", "Tests.gsproj::Smoke")
        self.assertEqual(2, result.returncode)
        self.assertIn("root of a clean Git worktree", result.stderr)

    def test_positive_test_selection_is_required(self) -> None:
        tree = self.tree()
        result = run_driver(
            "--tree", tree, "--bootstrap", self.package,
            "--work", self.root / "work")
        self.assertEqual(2, result.returncode)
        self.assertIn("at least one --test", result.stderr)

    def test_snapshot_bytes_come_from_the_recorded_commit(self) -> None:
        tree = self.tree()
        subprocess.run(["git", "init", "-b", "main", tree], check=True, capture_output=True)
        subprocess.run(
            ["git", "-C", tree, "config", "user.email", "adr0198@example.invalid"],
            check=True)
        subprocess.run(
            ["git", "-C", tree, "config", "user.name", "ADR 0198 Test"],
            check=True)
        subprocess.run(
            ["git", "-C", tree, "config", "filter.adr0198.clean",
             "sed s/WORKTREE/COMMIT/g"], check=True)
        subprocess.run(
            ["git", "-C", tree, "config", "filter.adr0198.smudge",
             "sed s/COMMIT/WORKTREE/g"], check=True)
        (tree / ".gitattributes").write_text(
            "payload.txt filter=adr0198\n", encoding="utf-8")
        (tree / "payload.txt").write_text("WORKTREE\n", encoding="utf-8")
        (tree / "nested").mkdir()
        (tree / "nested" / "tracked.txt").write_text("nested\n", encoding="utf-8")
        subprocess.run(["git", "-C", tree, "add", "."], check=True)
        subprocess.run(
            ["git", "-C", tree, "commit", "-m", "filtered fixture"],
            check=True, capture_output=True)
        self.assertEqual(
            b"COMMIT\n",
            subprocess.run(
                ["git", "-C", tree, "show", "HEAD:payload.txt"],
                check=True, capture_output=True).stdout)
        self.assertEqual(b"WORKTREE\n", (tree / "payload.txt").read_bytes())
        snapshot = self.root / "snapshot"
        result = run_driver("--freeze-source", tree, snapshot)
        self.assertEqual(0, result.returncode, result.stdout + result.stderr)
        self.assertEqual(b"COMMIT\n", (snapshot / "payload.txt").read_bytes())
        self.assertEqual(b"nested\n", (snapshot / "nested" / "tracked.txt").read_bytes())

    def test_snapshot_rejects_unstaged_tracked_edits_without_filters(self) -> None:
        tree = self.tree()
        subprocess.run(["git", "init", "-b", "main", tree], check=True, capture_output=True)
        subprocess.run(
            ["git", "-C", tree, "config", "user.email", "adr0198@example.invalid"],
            check=True)
        subprocess.run(
            ["git", "-C", tree, "config", "user.name", "ADR 0198 Test"],
            check=True)
        tracked = tree / "tracked.txt"
        tracked.write_text("before\n", encoding="utf-8")
        subprocess.run(["git", "-C", tree, "add", "."], check=True)
        subprocess.run(
            ["git", "-C", tree, "commit", "-m", "fixture"],
            check=True, capture_output=True)
        original = tracked.stat()
        tracked.write_text("after!\n", encoding="utf-8")
        os.utime(tracked, ns=(original.st_atime_ns, original.st_mtime_ns))
        result = run_driver("--freeze-source", tree, self.root / "snapshot")
        self.assertEqual(2, result.returncode)
        self.assertIn("tracked path differs from the Git index", result.stderr)

    def test_snapshot_rejects_newlines_in_tracked_paths(self) -> None:
        tree = self.tree()
        (tree / "hidden\n.targets").write_text("<Project />", encoding="utf-8")
        self.commit_tree(tree)
        result = run_driver("--freeze-source", tree, self.root / "snapshot")
        self.assertEqual(2, result.returncode)
        self.assertIn("snapshot paths cannot contain CR or LF", result.stderr)

    def test_snapshot_ignores_caller_git_environment_and_fsmonitor(self) -> None:
        tree = self.tree()
        subprocess.run(["git", "init", "-b", "main", tree], check=True, capture_output=True)
        subprocess.run(
            ["git", "-C", tree, "config", "user.email", "adr0198@example.invalid"],
            check=True)
        subprocess.run(
            ["git", "-C", tree, "config", "user.name", "ADR 0198 Test"],
            check=True)
        sentinel = self.root / "fsmonitor-ran"
        fake_git_ran = self.root / "fake-git-ran"
        monitor = self.root / "fsmonitor"
        monitor.write_text(
            f"#!/bin/sh\nprintf ran > {sentinel}\n", encoding="utf-8")
        monitor.chmod(0o755)
        subprocess.run(
            ["git", "-C", tree, "config", "core.fsmonitor", str(monitor)],
            check=True)
        (tree / "payload.txt").write_text("trusted\n", encoding="utf-8")
        subprocess.run(["git", "-C", tree, "add", "."], check=True)
        subprocess.run(
            ["git", "-C", tree, "commit", "-m", "git environment fixture"],
            check=True, capture_output=True)
        sentinel.unlink(missing_ok=True)
        attacker_bin = self.root / "attacker-bin"
        attacker_bin.mkdir()
        fake_git = attacker_bin / "git"
        fake_git.write_text(
            f"#!/bin/sh\nprintf ran > {fake_git_ran}\nexit 99\n", encoding="utf-8")
        fake_git.chmod(0o755)
        environment = os.environ.copy()
        environment.update({
            "GIT_DIR": str(self.root / "attacker.git"),
            "GIT_CONFIG_COUNT": "1",
            "GIT_CONFIG_KEY_0": "core.fsmonitor",
            "GIT_CONFIG_VALUE_0": str(monitor),
            "PATH": f"{attacker_bin}{os.pathsep}{environment['PATH']}",
        })
        snapshot = self.root / "snapshot"
        result = run_driver("--freeze-source", tree, snapshot, env=environment)
        self.assertEqual(0, result.returncode, result.stdout + result.stderr)
        self.assertEqual(b"trusted\n", (snapshot / "payload.txt").read_bytes())
        self.assertFalse(sentinel.exists())
        self.assertFalse(fake_git_ran.exists())

    def test_stage_trees_preserve_executable_file_modes(self) -> None:
        tree = self.tree()
        script = tree / "build.sh"
        script.write_text("#!/bin/sh\n", encoding="utf-8")
        script.chmod(0o755)
        self.commit_tree(tree)
        work = self.root / "work"
        result = run_driver(
            "--tree", tree, "--bootstrap", self.package, "--work", work,
            "--test", "Tests.gsproj::Smoke")
        self.assertEqual(2, result.returncode)
        self.assertEqual(0o755, (work / "stage-1" / "build.sh").stat().st_mode & 0o777)
        self.assertEqual(0o755, (work / "stage-2" / "build.sh").stat().st_mode & 0o777)

    def test_snapshot_ignores_git_replacement_objects(self) -> None:
        tree = self.tree()
        subprocess.run(["git", "init", "-b", "main", tree], check=True, capture_output=True)
        subprocess.run(
            ["git", "-C", tree, "config", "user.email", "adr0198@example.invalid"],
            check=True)
        subprocess.run(
            ["git", "-C", tree, "config", "user.name", "ADR 0198 Test"],
            check=True)
        (tree / "payload.txt").write_text("ORIGINAL\n", encoding="utf-8")
        subprocess.run(["git", "-C", tree, "add", "."], check=True)
        subprocess.run(
            ["git", "-C", tree, "commit", "-m", "replacement fixture"],
            check=True, capture_output=True)
        original = subprocess.run(
            ["git", "-C", tree, "rev-parse", "HEAD:payload.txt"],
            check=True, capture_output=True, text=True).stdout.strip()
        replacement = subprocess.run(
            ["git", "-C", tree, "hash-object", "-w", "--stdin"],
            input=b"REPLACEMENT\n", check=True, capture_output=True).stdout.decode().strip()
        subprocess.run(
            ["git", "-C", tree, "replace", original, replacement], check=True)
        self.assertEqual(
            "",
            subprocess.run(
                ["git", "-C", tree, "status", "--porcelain=v1"],
                check=True, capture_output=True, text=True).stdout)
        snapshot = self.root / "snapshot"
        result = run_driver("--freeze-source", tree, snapshot)
        self.assertEqual(0, result.returncode, result.stdout + result.stderr)
        self.assertEqual(b"ORIGINAL\n", (snapshot / "payload.txt").read_bytes())

    def test_stage1_version_must_differ_from_bootstrap(self) -> None:
        tree = self.tree()
        result = run_driver(
            "--tree", tree, "--bootstrap", self.package,
            "--work", self.root / "work", "--stage1-version", "0.4.591")
        self.assertEqual(2, result.returncode)
        self.assertIn("must differ", result.stderr)

    def test_absolute_assembly_path_is_rejected(self) -> None:
        tree = self.tree()
        result = run_driver(
            "--tree", tree, "--bootstrap", self.package,
            "--work", self.root / "work", "--assembly", self.package)
        self.assertEqual(2, result.returncode)
        self.assertIn("relative to the stage output root", result.stderr)

    def test_symbolic_link_root_is_rejected_before_resolution(self) -> None:
        tree = self.tree()
        alias = self.root / "tree-alias"
        alias.symlink_to(tree, target_is_directory=True)
        result = run_driver(
            "--tree", alias, "--bootstrap", self.package,
            "--work", self.root / "work")
        self.assertEqual(2, result.returncode)
        self.assertIn("symbolic-link path", result.stderr)

    def test_repeated_roots_and_tests_are_rejected(self) -> None:
        for arguments in (
            ("--project", "App.gsproj", "--project", "App.gsproj"),
            ("--test", "Tests.gsproj::A", "--test", "Tests.gsproj::A"),
        ):
            with self.subTest(arguments=arguments):
                tree = self.tree()
                result = run_driver(
                    "--tree", tree, "--bootstrap", self.package,
                    "--work", self.root / "work", *arguments)
                self.assertEqual(2, result.returncode)
                self.assertIn("repeated --", result.stderr)
                remove_tree(tree)
                remove_tree(self.root / "work")

    def test_sandbox_hides_secrets_caller_siblings_controller_and_network(self) -> None:
        if shutil.which("bwrap", path=os.defpath) is None:
            self.skipTest("bubblewrap is not installed")
        tree = self.tree()
        writable = self.root / "allowed"
        caller = self.root / "caller-tree" / "secret"
        sibling = self.root / "sibling-stage" / "secret"
        evidence = self.root / "evidence" / "receipt"
        caller.parent.mkdir()
        sibling.parent.mkdir()
        evidence.parent.mkdir()
        caller.write_text("caller", encoding="utf-8")
        sibling.write_text("secret", encoding="utf-8")
        evidence.write_text("evidence", encoding="utf-8")
        result = run_driver(
            "--sandbox-probe", tree, writable, caller, sibling, evidence)
        self.assertEqual(0, result.returncode, result.stdout + result.stderr)
        self.assertTrue((writable / "allowed-write").is_file())
        self.assertFalse((tree / "forbidden-write").exists())


class ReceiptBoundaryTests(unittest.TestCase):
    def setUp(self) -> None:
        suffix = self.id().rsplit(".", 1)[-1]
        self.root = REPO / "build" / f".stage2-receipt-test-{suffix}"
        remove_tree(self.root)
        self.root.mkdir()
        self.run_id = "run-adr0198"

    def tearDown(self) -> None:
        remove_tree(self.root)

    def receipt(self, name: str, nonce: str) -> Path:
        log = self.root / f"{name}.log"
        output = self.root / f"{name}.dll"
        events = self.root / f"{name}.events"
        log.write_text("log", encoding="utf-8")
        output.write_bytes(b"output")
        events.write_text("events", encoding="utf-8")
        receipt = self.root / f"{name}.json"
        receipt.write_text(json.dumps({
            "runId": self.run_id,
            "nonceCommitment": nonce,
            "stage": "stage-2",
            "purpose": "test",
            "pid": 123,
            "arguments": ["dotnet", "test"],
            "sandboxArgumentsSha256": "b" * 64,
            "graphIdentity": "c" * 64,
            "startedNs": 1,
            "completedNs": 2,
            "exitCode": 0,
            "stdout": {
                "path": str(log),
                "sha256": hashlib.sha256(log.read_bytes()).hexdigest(),
            },
            "outputs": [{
                "path": str(output),
                "size": output.stat().st_size,
                "sha256": hashlib.sha256(output.read_bytes()).hexdigest(),
            }],
            "events": {
                "path": str(events),
                "sha256": hashlib.sha256(events.read_bytes()).hexdigest(),
                "processPid": 123,
                "challengeCommitment": "2" * 64,
            },
        }), encoding="utf-8")
        return receipt

    def test_fresh_receipt_is_accepted(self) -> None:
        receipt = self.receipt("one", "1" * 64)
        result = run_driver("--verify-receipts", self.run_id, receipt)
        self.assertEqual(0, result.returncode, result.stdout + result.stderr)

    def test_replayed_receipt_and_nonce_are_rejected(self) -> None:
        first = self.receipt("one", "1" * 64)
        second = self.receipt("two", "1" * 64)
        for receipts in ((first, first), (first, second)):
            with self.subTest(receipts=receipts):
                result = run_driver(
                    "--verify-receipts", self.run_id, *receipts)
                self.assertEqual(2, result.returncode)
                self.assertIn("replayed", result.stderr)

    def test_stale_or_mismatched_receipt_is_rejected(self) -> None:
        receipt = self.receipt("one", "1" * 64)
        result = run_driver("--verify-receipts", "other-run", receipt)
        self.assertEqual(2, result.returncode)
        self.assertIn("stale", result.stderr)

    def test_output_log_and_event_replacement_are_rejected(self) -> None:
        for suffix in (".dll", ".log", ".events"):
            with self.subTest(suffix=suffix):
                receipt = self.receipt("one", "1" * 64)
                (self.root / f"one{suffix}").write_text("replaced", encoding="utf-8")
                result = run_driver(
                    "--verify-receipts", self.run_id, receipt)
                self.assertEqual(2, result.returncode)
                remove_tree(self.root)
                self.root.mkdir()

    def test_forged_and_replayed_test_events_are_rejected(self) -> None:
        key = bytes(range(32))
        payload = json.dumps({"type": "started"}, separators=(",", ":"))
        mac = hmac.new(
            key, b"0\n" + payload.encode(), hashlib.sha256).hexdigest()
        events = self.root / "events.jsonl"
        events.write_text(json.dumps({
            "sequence": 0, "payload": payload, "mac": mac}) + "\n",
            encoding="utf-8")
        valid = run_driver("--verify-events", key.hex(), events)
        self.assertEqual(0, valid.returncode, valid.stdout + valid.stderr)
        for mutation in ("forged", "replayed"):
            with self.subTest(mutation=mutation):
                rows = events.read_text(encoding="utf-8")
                if mutation == "forged":
                    envelope = json.loads(rows)
                    envelope["payload"] = json.dumps(
                        {"type": "completed"}, separators=(",", ":"))
                    rows = json.dumps(envelope) + "\n"
                else:
                    rows += rows
                events.write_text(rows, encoding="utf-8")
                result = run_driver("--verify-events", key.hex(), events)
                self.assertEqual(2, result.returncode)
                events.write_text(json.dumps({
                    "sequence": 0, "payload": payload, "mac": mac}) + "\n",
                    encoding="utf-8")

    def test_test_results_must_name_the_bound_test_assembly(self) -> None:
        key = bytes(range(32))
        accepted = self.root / "accepted.dll"
        stale = self.root / "stale.dll"
        accepted.write_bytes(b"accepted")
        stale.write_bytes(b"stale")
        events = self.root / "events.jsonl"

        def write_events(source: Path) -> None:
            rows = [
                {"type": "started"},
                {"type": "result", "name": "Fixture.Test",
                 "source": str(source), "outcome": "Passed"},
                {"type": "completed", "total": 1, "passed": 1, "failed": 0,
                 "skipped": 0, "canceled": False, "aborted": False},
            ]
            envelopes = []
            for sequence, row in enumerate(rows):
                payload = json.dumps(row, separators=(",", ":"))
                mac = hmac.new(
                    key, f"{sequence}\n{payload}".encode(),
                    hashlib.sha256).hexdigest()
                envelopes.append(json.dumps({
                    "sequence": sequence, "payload": payload, "mac": mac}))
            events.write_text("\n".join(envelopes) + "\n", encoding="utf-8")

        write_events(stale)
        rejected = run_driver(
            "--verify-test-events", key.hex(), events, accepted)
        self.assertEqual(2, rejected.returncode)
        self.assertIn("accepted test assembly", rejected.stderr)
        write_events(accepted)
        valid = run_driver(
            "--verify-test-events", key.hex(), events, accepted)
        self.assertEqual(0, valid.returncode, valid.stdout + valid.stderr)


class ResolvedInputBoundaryTests(unittest.TestCase):
    def setUp(self) -> None:
        suffix = self.id().rsplit(".", 1)[-1]
        self.root = REPO / "build" / f".stage2-input-test-{suffix}"
        remove_tree(self.root)
        self.root.mkdir()

    def tearDown(self) -> None:
        remove_tree(self.root)

    def test_existing_input_outside_trusted_roots_is_rejected(self) -> None:
        trusted = self.root / "trusted"
        trusted.mkdir()
        accepted = trusted / "accepted.dll"
        outside = self.root / "outside.dll"
        accepted.write_bytes(b"accepted")
        outside.write_bytes(b"outside")
        valid = run_driver("--validate-input-root", trusted, accepted)
        self.assertEqual(0, valid.returncode, valid.stdout + valid.stderr)
        rejected = run_driver("--validate-input-root", trusted, outside)
        self.assertEqual(2, rejected.returncode)
        self.assertIn("outside accepted roots", rejected.stderr)

    def test_source_manifest_rejects_extra_files_and_aliases(self) -> None:
        accepted = self.root / "accepted.txt"
        accepted.write_bytes(b"accepted")
        nested = self.root / "accepted" / "child.txt"
        nested.parent.mkdir()
        nested.write_bytes(b"nested")
        expected = sorted(
            (stage2.identity(self.root, accepted),
             stage2.identity(self.root, nested)),
            key=lambda row: row.path)
        stage2.verify_manifest(self.root, expected)
        extra = self.root / "extra.txt"
        extra.write_bytes(b"extra")
        with self.assertRaisesRegex(
            stage2.CertificationError, "manifest changed",
        ):
            stage2.verify_manifest(self.root, expected)
        extra.unlink()
        (self.root / "alias.txt").symlink_to(accepted)
        with self.assertRaisesRegex(
            stage2.CertificationError, "contains an alias",
        ):
            stage2.verify_manifest(self.root, expected)

    def test_test_adapter_requires_an_exact_hash_allowlist(self) -> None:
        adapter = self.root / "Fake.TestAdapter.dll"
        adapter.write_bytes(b"synthetic passing adapter")
        rejected = run_driver("--validate-test-adapter", adapter)
        self.assertEqual(2, rejected.returncode)
        self.assertIn("not hash-allowlisted", rejected.stderr)
        digest = hashlib.sha256(adapter.read_bytes()).hexdigest()
        caller_allowlisted = run_driver("--validate-test-adapter", adapter, digest)
        self.assertEqual(2, caller_allowlisted.returncode)
        self.assertIn("not hash-allowlisted", caller_allowlisted.stderr)

    def test_adjacent_vstest_adapter_requires_an_exact_hash_allowlist(self) -> None:
        output = self.root / "out"
        output.mkdir()
        adapter = output / "Synthetic.TestAdapter.dll"
        adapter.write_bytes(b"synthetic passing adapter")
        rejected = run_driver("--validate-vstest-extensions", output)
        self.assertEqual(2, rejected.returncode)
        self.assertIn("not hash-allowlisted", rejected.stderr)
        digest = hashlib.sha256(adapter.read_bytes()).hexdigest()
        caller_allowlisted = run_driver(
            "--validate-vstest-extensions", output, digest)
        self.assertEqual(2, caller_allowlisted.returncode)
        self.assertIn("not hash-allowlisted", caller_allowlisted.stderr)

    def test_adjacent_project_vstest_logger_is_rejected(self) -> None:
        output = self.root / "out"
        output.mkdir()
        (output / "Forged.TestLogger.dll").write_bytes(b"forged logger")
        result = run_driver("--validate-vstest-extensions", output)
        self.assertEqual(2, result.returncode)
        self.assertIn("project-supplied VSTest extension", result.stderr)

    def test_adjacent_adapter_dependency_is_hash_bound(self) -> None:
        output = self.root / "out"
        output.mkdir()
        dependency = output / "xunit.runner.utility.netcoreapp10.dll"
        dependency.write_bytes(b"forged adapter dependency")
        digest = hashlib.sha256(dependency.read_bytes()).hexdigest()
        result = run_driver(
            "--validate-vstest-extensions", output, digest)
        self.assertEqual(2, result.returncode)
        self.assertIn("not hash-allowlisted", result.stderr)

    def test_locked_package_testhost_is_accepted(self) -> None:
        output = self.root / "out"
        packages = self.root / "packages"
        output.mkdir()
        package = packages / "microsoft.testplatform.testhost" / "1.0"
        package.mkdir(parents=True)
        (output / "testhost.dll").write_bytes(b"locked test host")
        (package / "testhost.dll").write_bytes(b"locked test host")
        deps = json.dumps({
            "runtimeTarget": {"name": "net10.0"},
            "targets": {
                "net10.0": {
                    "testhost/1.0": {
                        "runtime": {
                            "lib/net10.0/Microsoft.TestPlatform.Core.dll": {},
                        },
                    },
                },
            },
        }).encode()
        for name, content in (
            ("testhost.deps.json", deps),
            ("testhost.runtimeconfig.json", b"{}"),
            ("Microsoft.TestPlatform.Core.dll", b"locked runtime"),
        ):
            (output / name).write_bytes(content)
            (package / name).write_bytes(content)
        tp_fr = package / "lib" / "net10.0" / "fr"
        tp_de = package / "lib" / "net10.0" / "de"
        tp_fr.mkdir(parents=True)
        tp_de.mkdir(parents=True)
        tp_sat_name = "Microsoft.VisualStudio.TestPlatform.ObjectModel.resources.dll"
        (tp_fr / tp_sat_name).write_bytes(b"locked tp french satellite")
        (tp_de / tp_sat_name).write_bytes(b"locked tp german satellite")
        (output / "fr").mkdir(parents=True)
        (output / "de").mkdir(parents=True)
        (output / "fr" / tp_sat_name).write_bytes(b"locked tp french satellite")
        (output / "de" / tp_sat_name).write_bytes(b"locked tp german satellite")
        approved = hashlib.sha256(b"locked test host").hexdigest()
        package_manifest = hashlib.sha256(json.dumps([
            dataclasses.asdict(row) for row in stage2.directory_manifest(package)
        ], sort_keys=True).encode()).hexdigest()
        stage2.validate_vstest_extensions(
            output, set(), packages, {approved}, {package_manifest})
        (output / "fr" / tp_sat_name).write_bytes(b"locked tp german satellite")
        with self.assertRaisesRegex(
            stage2.CertificationError,
            "test output package asset differs from the locked package",
        ):
            stage2.validate_vstest_extensions(
                output, set(), packages, {approved}, {package_manifest})
        (output / "fr" / tp_sat_name).write_bytes(b"locked tp french satellite")
        (output / "Microsoft.TestPlatform.Core.dll").write_bytes(b"forged runtime")
        with self.assertRaisesRegex(
            stage2.CertificationError, "runtime closure",
        ):
            stage2.validate_vstest_extensions(
                output, set(), packages, {approved}, {package_manifest})
        (output / "Microsoft.TestPlatform.Core.dll").write_bytes(b"locked runtime")
        transitive_pkg = packages / "newtonsoft.json" / "13.0.3" / "lib" / "net6.0"
        transitive_pkg.mkdir(parents=True)
        (transitive_pkg / "Newtonsoft.Json.dll").write_bytes(b"locked newtonsoft")
        (output / "Newtonsoft.Json.dll").write_bytes(b"locked newtonsoft")
        stage2.validate_vstest_extensions(
            output, set(), packages, {approved}, {package_manifest})
        (output / "Newtonsoft.Json.dll").write_bytes(b"replaced transitive dependency")
        with self.assertRaisesRegex(
            stage2.CertificationError,
            "test output package asset differs from the locked package",
        ):
            stage2.validate_vstest_extensions(
                output, set(), packages, {approved}, {package_manifest})
        (output / "Newtonsoft.Json.dll").write_bytes(b"locked newtonsoft")
        fr_pkg = packages / "fixture.resources" / "1.0.0" / "lib" / "net10.0" / "fr"
        de_pkg = packages / "fixture.resources" / "1.0.0" / "lib" / "net10.0" / "de"
        fr_pkg.mkdir(parents=True)
        de_pkg.mkdir(parents=True)
        (fr_pkg / "Fixture.resources.dll").write_bytes(b"locked french satellite")
        (de_pkg / "Fixture.resources.dll").write_bytes(b"locked german satellite")
        (output / "fr" / "Fixture.resources.dll").write_bytes(b"locked french satellite")
        (output / "de" / "Fixture.resources.dll").write_bytes(b"locked german satellite")
        stage2.validate_vstest_extensions(
            output, set(), packages, {approved}, {package_manifest})
        (output / "fr" / "Fixture.resources.dll").write_bytes(b"locked german satellite")
        with self.assertRaisesRegex(
            stage2.CertificationError,
            "test output package asset differs from the locked package",
        ):
            stage2.validate_vstest_extensions(
                output, set(), packages, {approved}, {package_manifest})
        (output / "fr" / "Fixture.resources.dll").write_bytes(b"locked french satellite")
        (output / "testhost.dll").write_bytes(b"other locked package")
        (package / "other.dll").write_bytes(b"other locked package")
        with self.assertRaisesRegex(
            stage2.CertificationError, "not an approved package payload",
        ):
            stage2.validate_vstest_extensions(
                output, set(), packages, {approved}, {package_manifest})


class RuntimeOutputBoundaryTests(unittest.TestCase):
    def setUp(self) -> None:
        suffix = self.id().rsplit(".", 1)[-1]
        self.root = REPO / "build" / f".stage2-output-test-{suffix}"
        remove_tree(self.root)
        self.root.mkdir()

    def tearDown(self) -> None:
        remove_tree(self.root)

    def test_changed_and_unbound_runtime_outputs_are_rejected(self) -> None:
        target = self.root / "Tests.dll"
        sidecar = self.root / "Tests.runtimeconfig.json"
        target.write_bytes(b"target")
        sidecar.write_bytes(b"sidecar")
        rows = [{
            "path": str(path),
            "sha256": hashlib.sha256(path.read_bytes()).hexdigest(),
        } for path in (target, sidecar)]
        manifest = self.root.parent / f"{self.root.name}.json"
        manifest.write_text(json.dumps(rows), encoding="utf-8")
        self.addCleanup(manifest.unlink, missing_ok=True)
        valid = run_driver("--verify-output-closure", self.root, manifest)
        self.assertEqual(0, valid.returncode, valid.stdout + valid.stderr)
        sidecar.write_bytes(b"changed")
        changed = run_driver("--verify-output-closure", self.root, manifest)
        self.assertEqual(2, changed.returncode)
        sidecar.write_bytes(b"sidecar")
        (self.root / "forged.deps.json").write_bytes(b"forged")
        extra = run_driver("--verify-output-closure", self.root, manifest)
        self.assertEqual(2, extra.returncode)

    def test_test_runtime_must_load_certified_product_bytes(self) -> None:
        certified = self.root / "Core" / "GSharp.Core.dll"
        test_target = self.root / "Core.Tests" / "Core.Tests.dll"
        certified.parent.mkdir()
        test_target.parent.mkdir()
        certified.write_bytes(b"certified")
        test_target.write_bytes(b"tests")
        test_target.with_suffix(".deps.json").write_text(json.dumps({
            "runtimeTarget": {"name": "net10.0"},
            "targets": {
                "net10.0": {
                    "Core/1.0": {
                        "runtime": {"GSharp.Core.dll": {}},
                    },
                },
            },
        }), encoding="utf-8")
        loaded = test_target.parent / certified.name
        loaded.write_bytes(certified.read_bytes())
        stage2.validate_certified_runtime_closure(
            test_target, self.root, ["Core/GSharp.Core.dll"])
        loaded.write_bytes(b"replacement")
        with self.assertRaisesRegex(
            stage2.CertificationError, "does not use the certified output",
        ):
            stage2.validate_certified_runtime_closure(
                test_target, self.root, ["Core/GSharp.Core.dll"])
        loaded.write_bytes(certified.read_bytes())
        test_target.with_suffix(".deps.json").write_text(json.dumps({
            "runtimeTarget": {"name": "active"},
            "targets": {
                "active": {"Tests/1.0": {"runtime": {"Tests.dll": {}}}},
                "inactive": {
                    "Core/1.0": {"runtime": {"GSharp.Core.dll": {}}},
                },
            },
        }), encoding="utf-8")
        with self.assertRaisesRegex(
            stage2.CertificationError, "contains no certified output",
        ):
            stage2.validate_certified_runtime_closure(
                test_target, self.root, ["Core/GSharp.Core.dll"])


class ToolchainManifestTests(unittest.TestCase):
    def setUp(self) -> None:
        suffix = self.id().rsplit(".", 1)[-1]
        self.root = REPO / "build" / f".stage2-toolchain-test-{suffix}"
        remove_tree(self.root)
        self.root.mkdir()

    def tearDown(self) -> None:
        remove_tree(self.root)

    def test_resolution_normalizes_only_nested_build_scheduling(self) -> None:
        ordinary = {"BuildProjectReferences": "true"}
        isolated = {"BuildProjectReferences": "false"}
        self.assertEqual(
            {"BuildProjectReferences": "false"},
            stage2.resolution_properties(ordinary))
        self.assertEqual(isolated, stage2.resolution_properties(isolated))
        self.assertEqual({"BuildProjectReferences": "true"}, ordinary)

    def test_rebuilt_project_plan_cannot_replace_frozen_graph(self) -> None:
        frozen = {"Dependency.gsproj": {"inputs": ["before"]}}
        stage2.require_frozen_graph(dict(frozen), frozen, "before-build")
        with self.assertRaisesRegex(
            stage2.CertificationError, "frozen graph changed",
        ):
            stage2.require_frozen_graph(
                {"Dependency.gsproj": {"inputs": ["after"]}},
                frozen, "before-build")

    def test_sandbox_masks_host_dotnet_roots(self) -> None:
        controller = object.__new__(stage2.Controller)
        controller.bwrap = Path("/usr/bin/bwrap")
        controller.toolchains = self.root / "toolchains"
        controller.mutable = self.root / "mutable"
        tree = self.root / "tree"
        writable = self.root / "writable"
        toolchain = self.root / "stage-toolchain"
        feed = self.root / "feed"
        host_sdk = self.root / "host-sdk"
        for path in (controller.toolchains, tree, writable, toolchain, feed, host_sdk):
            path.mkdir(parents=True, exist_ok=True)
        (controller.mutable / "stage-1/runtime/temp").mkdir(parents=True)
        controller.stage_toolchain = lambda _: toolchain
        controller.offline_feed = lambda _: feed
        original = stage2.HOST_DOTNET_ROOTS
        stage2.HOST_DOTNET_ROOTS = (host_sdk,)
        try:
            arguments = controller.sandbox_command(
                tree, [writable], ["/bin/true"],
                {"ADR0198_STAGE": "stage-1"})
        finally:
            stage2.HOST_DOTNET_ROOTS = original
        hidden = controller.toolchains / "hidden-host-sdk"
        self.assertIn(
            ["--ro-bind", str(hidden), str(host_sdk)],
            [arguments[index:index + 3] for index in range(len(arguments) - 2)])

    def test_dotnet_root_ignores_caller_path(self) -> None:
        attacker = self.root / "attacker"
        attacker.mkdir()
        fake = attacker / "dotnet"
        fake.write_text("#!/bin/sh\nexit 99\n", encoding="utf-8")
        fake.chmod(0o755)
        environment = os.environ.copy()
        environment["PATH"] = f"{attacker}{os.pathsep}{environment['PATH']}"
        environment["HOME"] = str(attacker)
        fake_home = attacker / ".dotnet"
        fake_home.mkdir()
        (fake_home / "dotnet").write_bytes(b"untrusted")
        (fake_home / "dotnet").chmod(0o755)
        result = subprocess.run(
            [
                sys.executable, "-c",
                f"import runpy,sys; sys.path.insert(0,{str(DRIVER.parent)!r}); "
                f"m=runpy.run_path({str(DRIVER)!r}); "
                "exec(\"try:\\n print(m['trusted_dotnet']())"
                "\\nexcept m['CertificationError']:\\n print('unavailable')\")",
            ],
            cwd=REPO, text=True, capture_output=True, env=environment)
        self.assertEqual(0, result.returncode, result.stdout + result.stderr)
        self.assertNotEqual(attacker.resolve(), Path(result.stdout.strip()))

    def test_complete_toolchain_manifest_rejects_changed_bytes(self) -> None:
        executable = self.root / "dotnet"
        task = self.root / "sdk" / "MSBuild.dll"
        task.parent.mkdir()
        executable.write_bytes(b"dotnet")
        task.write_bytes(b"msbuild")
        rows = []
        for path in (executable, task):
            rows.append({
                "path": path.relative_to(self.root).as_posix(),
                "mode": path.stat().st_mode & 0o7777,
                "size": path.stat().st_size,
                "sha256": hashlib.sha256(path.read_bytes()).hexdigest(),
            })
        manifest = self.root.parent / f"{self.root.name}.json"
        manifest.write_text(json.dumps(rows), encoding="utf-8")
        self.addCleanup(manifest.unlink, missing_ok=True)
        valid = run_driver("--verify-directory-manifest", self.root, manifest)
        self.assertEqual(0, valid.returncode, valid.stdout + valid.stderr)
        task.write_bytes(b"changed")
        rejected = run_driver("--verify-directory-manifest", self.root, manifest)
        self.assertEqual(2, rejected.returncode)
        self.assertIn("directory manifest changed", rejected.stderr)

    def test_verify_dotnet_archive_extracts_verified_toolchain_and_rejects_tampering(self) -> None:
        staging = self.root / "sdk-staging"
        (staging / "host").mkdir(parents=True)
        (staging / "shared").mkdir(parents=True)
        (staging / "sdk" / stage2.TRUSTED_DOTNET_SDK_VERSION / "Sdks").mkdir(parents=True)
        (staging / "packs").mkdir(parents=True)
        (staging / "metadata").mkdir(parents=True)
        (staging / "dotnet").write_bytes(b"#!/bin/sh\nexit 0\n")
        (staging / "dotnet").chmod(0o755)
        (staging / "host" / "fxr.dll").write_bytes(b"fxr")
        (staging / "shared" / "core.dll").write_bytes(b"core")
        (staging / "sdk" / stage2.TRUSTED_DOTNET_SDK_VERSION / "Sdks" / "marker.txt").write_bytes(b"sdk")
        (staging / "packs" / "ref.dll").write_bytes(b"packs")
        (staging / "metadata" / "ignored.txt").write_bytes(b"ignored")
        archive_path = self.root / "dotnet-sdk.tar.gz"
        with tarfile.open(archive_path, "w:gz") as archive:
            for item in sorted(staging.rglob("*")):
                archive.add(item, arcname=item.relative_to(staging).as_posix(), recursive=False)
        digest = hashlib.sha256(archive_path.read_bytes()).hexdigest()
        extracted = self.root / "extracted"
        valid = run_driver("--verify-dotnet-archive", archive_path, digest, extracted)
        self.assertEqual(0, valid.returncode, valid.stdout + valid.stderr)
        payload = json.loads(valid.stdout)
        self.assertEqual(str(extracted.resolve() / "dotnet"), payload["dotnet"])
        self.assertEqual(0o755, (extracted / "dotnet").stat().st_mode & 0o777)
        self.assertFalse((extracted / "metadata").exists())

        wrong_hash = "0" * 64
        rejected = run_driver("--verify-dotnet-archive", archive_path, wrong_hash, self.root / "bad-extract")
        self.assertEqual(2, rejected.returncode)
        self.assertIn("dotnet archive hash is not in the approved set", rejected.stderr)
        self.assertFalse((self.root / "bad-extract").exists())

        existing_dest = run_driver("--verify-dotnet-archive", archive_path, wrong_hash, extracted)
        self.assertEqual(2, existing_dest.returncode)
        self.assertIn("dotnet archive extraction root must not already exist", existing_dest.stderr)
        self.assertTrue((extracted / "dotnet").is_file())

    def write_dotnet_archive(self, path: Path) -> None:
        with tarfile.open(path, "w:gz") as archive:
            for relative in stage2.TRUSTED_DOTNET_COMPONENTS:
                name = relative if relative == Path("dotnet") else relative / "marker.txt"
                data = b"approved-" + relative.as_posix().encode()
                member = tarfile.TarInfo(name.as_posix())
                member.size = len(data)
                member.mode = 0o755 if relative == Path("dotnet") else 0o644
                archive.addfile(member, io.BytesIO(data))

    def test_dotnet_archive_default_snapshot_cannot_reuse_caller_archive(self) -> None:
        archive_path = self.root / ".sdk.archive"
        self.write_dotnet_archive(archive_path)
        original = archive_path.read_bytes()
        digest = hashlib.sha256(original).hexdigest()
        destination = self.root / "sdk"
        for mode in (0o600, 0o400):
            with self.subTest(mode=oct(mode)):
                remove_tree(destination)
                archive_path.chmod(mode)
                result = run_driver("--verify-dotnet-archive", archive_path, digest, destination)
                self.assertEqual(2, result.returncode, result.stdout + result.stderr)
                self.assertIn("dotnet archive and default dotnet archive snapshot are not disjoint",
                              result.stderr)
                self.assertNotIn("Traceback", result.stderr)
                self.assertFalse(destination.exists())
                self.assertEqual(original, archive_path.read_bytes())
                self.assertEqual(mode, archive_path.stat().st_mode & 0o777)

    def test_dotnet_archive_explicit_snapshot_must_be_frozen_and_approved(self) -> None:
        archive_path = self.root / "controller.archive"
        self.write_dotnet_archive(archive_path)
        original = archive_path.read_bytes()
        digest = hashlib.sha256(original).hexdigest()
        destination = self.root / "sdk"
        with self.subTest(snapshot="writable"):
            archive_path.chmod(0o600)
            with self.assertRaisesRegex(stage2.CertificationError, "snapshot must be read-only"):
                stage2.extract_verified_dotnet_archive(
                    archive_path, destination, {digest}, snapshot_path=archive_path)
            self.assertFalse(destination.exists())
        remove_tree(destination)
        archive_path.chmod(0o400)
        with self.subTest(snapshot="unapproved"):
            with self.assertRaisesRegex(stage2.CertificationError, "hash is not in the approved set"):
                stage2.extract_verified_dotnet_archive(
                    archive_path, destination, {"0" * 64}, snapshot_path=archive_path)
            self.assertFalse(destination.exists())
            self.assertEqual(original, archive_path.read_bytes())
            self.assertEqual(0o400, archive_path.stat().st_mode & 0o777)
        with self.subTest(snapshot="frozen-approved"):
            executable = stage2.extract_verified_dotnet_archive(
                archive_path, destination, {digest}, snapshot_path=archive_path)
            self.assertEqual(b"approved-dotnet", executable.read_bytes())
            self.assertEqual(original, archive_path.read_bytes())
            self.assertEqual(0o400, archive_path.stat().st_mode & 0o777)

    def test_system_owned_tree_components_only_validates_intermediate_ancestors(self) -> None:
        dotnet_root = self.root / "dotnet-root"
        (dotnet_root / "host").mkdir(parents=True)
        (dotnet_root / "shared").mkdir(parents=True)
        (dotnet_root / "sdk" / stage2.TRUSTED_DOTNET_SDK_VERSION).mkdir(parents=True)
        (dotnet_root / "sdk" / "9.0.100").mkdir(parents=True)
        (dotnet_root / "packs").mkdir(parents=True)
        (dotnet_root / "dotnet").write_bytes(b"#!/bin/sh\n")
        (dotnet_root / "dotnet").chmod(0o755)
        for path in [dotnet_root, *dotnet_root.rglob("*")]:
            path.chmod(0o755 if path.is_dir() else 0o644)
        unrelated = dotnet_root / "sdk" / "9.0.100" / "unrelated.txt"
        unrelated.write_bytes(b"sibling")
        unrelated.chmod(0o666)

        real_lstat = Path.lstat

        class _RootStat:
            def __init__(self, inner: os.stat_result) -> None:
                self._inner = inner
                self.st_mode = inner.st_mode
                self.st_uid = 0

        from unittest import mock

        with mock.patch.object(
            Path, "lstat", autospec=True, side_effect=lambda p: _RootStat(real_lstat(p))
        ):
            self.assertTrue(stage2.system_owned_tree(dotnet_root, components_only=True))
            (dotnet_root / "sdk").chmod(0o775)
            self.assertFalse(stage2.system_owned_tree(dotnet_root, components_only=True))
            (dotnet_root / "sdk").chmod(0o755)

            real_sdk = self.root / "real-sdk"
            shutil.move(str(dotnet_root / "sdk"), str(real_sdk))
            (dotnet_root / "sdk").symlink_to(real_sdk)
            self.assertFalse(stage2.system_owned_tree(dotnet_root, components_only=True))

    def test_dotnet_archive_snapshot_freezing_and_read_only_sdk_seeding(self) -> None:
        staging = self.root / "sdk-staging"
        (staging / "host").mkdir(parents=True)
        (staging / "shared").mkdir(parents=True)
        (staging / "sdk" / stage2.TRUSTED_DOTNET_SDK_VERSION / "Sdks").mkdir(parents=True)
        (staging / "packs").mkdir(parents=True)
        (staging / "dotnet").write_bytes(b"#!/bin/sh\nexit 0\n")
        (staging / "dotnet").chmod(0o755)
        (staging / "host" / "fxr.dll").write_bytes(b"fxr")
        (staging / "shared" / "core.dll").write_bytes(b"core")
        (staging / "sdk" / stage2.TRUSTED_DOTNET_SDK_VERSION / "Sdks" / "marker.txt").write_bytes(b"sdk")
        (staging / "packs" / "ref.dll").write_bytes(b"packs")
        archive_path = self.root / "dotnet-sdk.tar.gz"
        with tarfile.open(archive_path, "w:gz") as archive:
            for item in sorted(staging.rglob("*")):
                archive.add(item, arcname=item.relative_to(staging).as_posix(), recursive=False)
        digest = hashlib.sha256(archive_path.read_bytes()).hexdigest()

        bootstrap = self.root / f"{stage2.SDK_ID}.0.5.600.nupkg"
        with zipfile.ZipFile(bootstrap, "w") as zf:
            zf.writestr(
                f"{stage2.SDK_ID}.nuspec",
                f'<package><metadata><id>{stage2.SDK_ID}</id><version>0.5.600</version></metadata></package>',
            )
            zf.writestr("Sdk/Sdk.props", "<Project />")
            zf.writestr("Sdk/Sdk.targets", "<Project />")
            zf.writestr("tools/net10.0/any/gsc.dll", "compiler")

        caller = self.root / "caller"
        caller.mkdir()
        cache = self.root / "cache"
        cache.mkdir()
        work = self.root / "work"
        import argparse

        args = argparse.Namespace(
            tree=caller,
            migrated_tree=None,
            bootstrap=bootstrap,
            package_cache=cache,
            work=work,
            dotnet_archive=archive_path,
            dotnet_archive_sha256=[digest],
            dotnet_host_sha256=[],
            dotnet_root_manifest_sha256=[],
            allow_system_dotnet_manifest=False,
            config="Release",
            project=None,
            assembly=None,
            test=["test/Sample.Tests/Sample.Tests.gsproj"],
            test_adapter_sha256=[],
            test_env=[],
            stage1_version=None,
            min_tests=[],
            command_timeout=900,
        )
        controller = stage2.Controller(args)
        controller.work.mkdir(mode=0o700)
        for path in (
            controller.evidence, controller.reports, controller.logs,
            controller.mutable, controller.toolchains,
        ):
            path.mkdir(mode=0o700)
        controller.freeze_controller_inputs()
        # Mutating the caller's archive file after freeze must not affect extraction or reporting
        archive_path.write_bytes(b"tampered-after-freeze")
        seeded = controller.seed_sdk_resolution("stage-1", controller.bootstrap)
        self.assertEqual("0.5.600", seeded["version"])
        self.assertEqual(digest, controller.report["dotnetArchive"]["sha256"])
        injected_props = (
            controller.stage_dotnet("stage-1")
            / "sdk"
            / stage2.TRUSTED_DOTNET_SDK_VERSION
            / "Sdks"
            / stage2.SDK_ID
            / "Sdk"
            / "Sdk.props"
        )
        self.assertTrue(injected_props.is_file())

        malformed_archive = self.root / "malformed.tar.gz"
        malformed_archive.write_bytes(b"not-a-valid-tar-archive")
        malformed_digest = hashlib.sha256(malformed_archive.read_bytes()).hexdigest()
        with self.assertRaisesRegex(stage2.CertificationError, "invalid dotnet archive"):
            stage2.extract_verified_dotnet_archive(
                malformed_archive, self.root / "malformed-extract", {malformed_digest})
        malformed_work = self.root / "malformed-work"
        malformed_args = argparse.Namespace(**{
            **vars(args),
            "work": malformed_work,
            "dotnet_archive": malformed_archive,
            "dotnet_archive_sha256": [malformed_digest],
        })
        malformed_controller = stage2.Controller(malformed_args)
        malformed_controller.preflight = lambda: (  # type: ignore[method-assign]
            malformed_controller.reports.mkdir(parents=True, exist_ok=True),
            malformed_controller.toolchains.mkdir(parents=True, exist_ok=True),
            malformed_controller.resolve_installed_dotnet(),
        )
        self.assertEqual(2, malformed_controller.certify())
        report = json.loads((malformed_controller.reports / "stage2-report.json").read_text(encoding="utf-8"))
        self.assertFalse(report["certified"])
        self.assertIn("invalid dotnet archive", report["error"])

    def test_freeze_migrated_tree_preserves_empty_directory_build_conditions(self) -> None:
        migrated = self.root / "migrated"
        (migrated / "gate" / "empty").mkdir(parents=True)
        (migrated / "Probe.proj").write_text(
            """<Project>
  <Target Name="Build">
    <WriteLinesToFile File="$(ProbeOutput)" Lines="present" Overwrite="true"
                      Condition="Exists('gate/empty')" />
    <WriteLinesToFile File="$(ProbeOutput)" Lines="absent" Overwrite="true"
                      Condition="!Exists('gate/empty')" />
  </Target>
</Project>
""", encoding="utf-8")

        def build(tree: Path, output: Path) -> bytes:
            result = subprocess.run(
                ["dotnet", "msbuild", "Probe.proj", "-target:Build",
                 f"-p:ProbeOutput={output}", "-nologo", "-verbosity:quiet", "-nr:false"],
                cwd=tree, text=True, capture_output=True,
                env={**os.environ, "MSBUILDDISABLENODEREUSE": "1",
                     "DOTNET_CLI_DO_NOT_USE_MSBUILD_SERVER": "1"})
            self.assertEqual(0, result.returncode, result.stdout + result.stderr)
            return output.read_bytes()

        expected = b"present" + os.linesep.encode()
        self.assertEqual(expected, build(migrated, self.root / "caller-output.txt"))
        snapshot = self.root / "snapshot"
        frozen = run_driver("--freeze-migrated-tree", migrated, snapshot)
        self.assertEqual(0, frozen.returncode, frozen.stdout + frozen.stderr)
        self.assertEqual(1, json.loads(frozen.stdout)["files"])
        for stage in ("stage-1", "stage-2"):
            with self.subTest(stage=stage):
                tree = self.root / stage
                stage2.clone_snapshot(snapshot, tree)
                self.assertEqual(expected, build(tree, self.root / f"{stage}-output.txt"))

    def test_empty_directory_changes_are_detected_in_caller_and_snapshot(self) -> None:
        for boundary in ("caller", "snapshot"):
            for mutation in ("add", "remove", "rename"):
                with self.subTest(boundary=boundary, mutation=mutation):
                    suffix = f"{boundary}-{mutation}"
                    migrated = self.root / f"migrated-{suffix}"
                    (migrated / "empty").mkdir(parents=True)
                    (migrated / "App.gs").write_bytes(b"package app\n")
                    snapshot = self.root / f"snapshot-{suffix}"
                    manifest, original_identity = stage2.freeze_migrated_tree(migrated, snapshot)
                    plan = self.root / f"manifest-{suffix}.json"
                    plan.write_text(json.dumps(
                        [dataclasses.asdict(row) for row in manifest]), encoding="utf-8")
                    tree = migrated if boundary == "caller" else snapshot
                    self.assertTrue((tree / "empty").is_dir())
                    if boundary == "caller":
                        stage2.verify_migrated_caller_unchanged(tree, original_identity)
                    else:
                        valid = run_driver("--verify-manifest", tree, plan)
                        self.assertEqual(0, valid.returncode, valid.stdout + valid.stderr)
                    mode = tree.stat().st_mode & 0o777
                    tree.chmod(mode | 0o200)
                    try:
                        if mutation == "add":
                            (tree / "extra").mkdir()
                        elif mutation == "remove":
                            (tree / "empty").rmdir()
                        else:
                            (tree / "empty").rename(tree / "renamed")
                    finally:
                        tree.chmod(mode)
                    if boundary == "caller":
                        with self.assertRaisesRegex(
                            stage2.CertificationError, "caller migrated tree changed",
                        ):
                            stage2.verify_migrated_caller_unchanged(tree, original_identity)
                        changed = run_driver(
                            "--freeze-migrated-tree", tree, self.root / f"changed-{suffix}")
                        self.assertEqual(0, changed.returncode, changed.stdout + changed.stderr)
                        self.assertNotEqual(
                            original_identity["migratedTreeSha256"],
                            json.loads(changed.stdout)["git"]["migratedTreeSha256"])
                    else:
                        rejected = run_driver("--verify-manifest", tree, plan)
                        self.assertEqual(2, rejected.returncode, rejected.stdout + rejected.stderr)
                        self.assertIn("manifest", rejected.stderr)

    def test_freeze_migrated_tree_preserves_modes_and_detects_post_freeze_mutations(self) -> None:
        migrated = self.root / "migrated"
        (migrated / "src").mkdir(parents=True)
        (migrated / "src" / "App.gs").write_text("package app\n", encoding="utf-8")
        script = migrated / "build.sh"
        script.write_text("#!/bin/sh\n", encoding="utf-8")
        script.chmod(0o755)
        snapshot = self.root / "snapshot"
        manifest, identity = stage2.freeze_migrated_tree(migrated, snapshot)
        self.assertEqual(
            ["build.sh", "src/App.gs"],
            [row.path for row in manifest if not isinstance(row, stage2.DirectoryIdentity)])
        self.assertIn("migratedTreeSha256", identity)
        self.assertEqual(0o555, (snapshot / "build.sh").stat().st_mode & 0o777)
        stage2.verify_migrated_caller_unchanged(migrated, identity)
        (migrated / "src" / "App.gs").write_text("package tampered\n", encoding="utf-8")
        with self.assertRaises(stage2.CertificationError):
            stage2.verify_migrated_caller_unchanged(migrated, identity)

    @unittest.skipIf(os.name == "nt", "POSIX permission bits are required")
    def test_migrated_caller_chmod_is_not_hidden_by_snapshot_normalization(self) -> None:
        for name, mode in (("App.gs", 0o640), ("build.sh", 0o750),
                           ("empty", 0o750), (".", 0o775), ("empty", 0o1755)):
            with self.subTest(path=name, mode=oct(mode)):
                suffix = f"{name.replace('.', '_')}-{mode:o}"
                migrated = self.root / f"migrated-{suffix}"
                (migrated / "empty").mkdir(parents=True)
                migrated.chmod(0o700)
                (migrated / "empty").chmod(0o700)
                source = migrated / "App.gs"
                source.write_bytes(b"package app\n")
                source.chmod(0o600)
                script = migrated / "build.sh"
                script.write_bytes(b"#!/bin/sh\n")
                script.chmod(0o700)
                original_bytes = (source.read_bytes(), script.read_bytes())
                snapshot = self.root / f"snapshot-{suffix}"
                manifest, identity = stage2.freeze_migrated_tree(migrated, snapshot)
                stage2.verify_migrated_caller_unchanged(migrated, identity)
                (migrated / name).chmod(mode)
                self.assertEqual(original_bytes, (source.read_bytes(), script.read_bytes()))
                with self.assertRaisesRegex(
                    stage2.CertificationError, "caller migrated tree changed",
                ):
                    stage2.verify_migrated_caller_unchanged(migrated, identity)
                stage2.verify_manifest(snapshot, manifest)
                if name == ".":
                    snapshot.chmod(0o755)
                    with self.assertRaisesRegex(stage2.CertificationError, "manifest changed"):
                        stage2.verify_manifest(snapshot, manifest)

    def test_freeze_migrated_tree_rejects_overlapping_roots_without_changing_caller(self) -> None:
        migrated = self.root / "migrated"
        migrated.mkdir()
        (migrated / "App.gs").write_text("package app\n", encoding="utf-8")
        alias = self.root / "caller-alias"
        alias.symlink_to(migrated, target_is_directory=True)
        original = stage2.migrated_tree_manifest(migrated)
        for snapshot in (migrated / "snapshot", migrated, self.root, alias / "snapshot"):
            with self.subTest(snapshot=snapshot):
                result = run_driver("--freeze-migrated-tree", migrated, snapshot)
                self.assertEqual(2, result.returncode, result.stdout + result.stderr)
                self.assertIn("caller tree and source snapshot are not disjoint", result.stderr)
                self.assertEqual(original, stage2.migrated_tree_manifest(migrated))
                self.assertFalse((migrated / "snapshot").exists())


class ArchiveCollisionTests(unittest.TestCase):
    def setUp(self) -> None:
        self.root = REPO / "build" / f".stage2-collision-test-{self.id().rsplit('.', 1)[-1]}"
        remove_tree(self.root)
        self.root.mkdir()

    def tearDown(self) -> None:
        remove_tree(self.root)

    def collisions(self, prefix: str) -> list[tuple[str, list[tuple[str, bytes]]]]:
        leaf = f"{prefix}/a.dll"
        return [
            ("duplicate", [(leaf, b"first"), (leaf, b"last")]),
            ("dot-alias", [(leaf, b"first"), (f"./{leaf}", b"last")]),
            ("separator-alias", [(leaf, b"first"), (leaf.replace("/", "//"), b"last")]),
            ("backslash-alias", [(leaf, b"first"), (leaf.replace("/", "\\"), b"last")]),
            ("case-alias", [(leaf, b"first"), (f"{prefix}/A.dll", b"last")]),
            ("parent-case-alias", [(leaf, b"first"), (f"{prefix.upper()}/b.dll", b"last")]),
            ("unicode-alias", [(f"{prefix}/é.dll", b"first"),
                               (f"{prefix}/e\u0301.dll", b"last")]),
            ("parent-first", [(prefix, b"parent"), (leaf, b"child")]),
            ("child-first", [(leaf, b"child"), (prefix, b"parent")]),
            ("file-directory", [(leaf, b"file"), (leaf + "/", b"")]),
            ("directory-file", [(leaf + "/", b""), (leaf, b"file")]),
            ("duplicate-directory", [(prefix + "/", b""), (prefix + "/", b"")]),
        ]

    def write_zip(self, path: Path, rows: list[tuple[str, bytes]]) -> None:
        import warnings

        with warnings.catch_warnings():
            warnings.simplefilter("ignore", UserWarning)
            with zipfile.ZipFile(path, "w") as archive:
                for name, data in rows:
                    archive.writestr(name, data)

    def test_zip_collisions_cannot_receive_payload_hash_or_resolution_approval(self) -> None:
        resolved = self.root / "resolved"
        for case, rows in self.collisions("Sdk/probe"):
            with self.subTest(case=case):
                package = self.root / f"{case}.nupkg"
                self.write_zip(package, rows)
                remove_tree(resolved)
                resolved.mkdir()
                # Match the old verifier's last-write-wins dictionary for aliases.
                if case in ("duplicate", "dot-alias", "separator-alias", "case-alias",
                            "unicode-alias", "backslash-alias"):
                    for name, data in rows:
                        target = resolved / Path(stage2.packer.entry_name(name))
                        target.parent.mkdir(parents=True, exist_ok=True)
                        target.write_bytes(data)
                for consumer, verify in (
                    ("payload-hash", lambda: stage2.package_payload_hash(package)),
                    ("resolved-payload", lambda: stage2.verify_resolved_sdk_payload(package, resolved)),
                ):
                    with self.subTest(consumer=consumer):
                        with self.assertRaisesRegex(stage2.CertificationError, "colliding archive"):
                            verify()

    def test_package_driver_rejects_collisions_without_replacing_existing_cache(self) -> None:
        for case, rows in self.collisions("lib/probe"):
            with self.subTest(case=case):
                source = self.root / case
                source.mkdir()
                package = source / "example.1.0.0.nupkg"
                self.write_zip(package, rows)
                (source / "example.1.0.0.nupkg.sha512").write_text(
                    base64.b64encode(hashlib.sha512(package.read_bytes()).digest()).decode(),
                    encoding="utf-8")
                destination = self.root / f"extracted-{case}"
                destination.mkdir()
                marker = destination / "keep.txt"
                marker.write_bytes(b"existing cache")
                result = run_driver("--verify-package-cache", source, destination)
                self.assertEqual(2, result.returncode, result.stdout + result.stderr)
                self.assertIn("colliding archive", result.stderr)
                self.assertNotIn("Traceback", result.stderr)
                self.assertEqual([marker], list(destination.rglob("*")))
                self.assertEqual(b"existing cache", marker.read_bytes())

    def test_sdk_cache_and_resolution_reject_collisions(self) -> None:
        installed = self.root / "installed"
        for relative in stage2.TRUSTED_DOTNET_COMPONENTS:
            path = installed / relative
            if relative == Path("dotnet"):
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_bytes(b"dotnet")
            else:
                path.mkdir(parents=True, exist_ok=True)
                (path / "marker.txt").write_bytes(b"trusted")
        (installed / "sdk" / stage2.TRUSTED_DOTNET_SDK_VERSION / "Sdks").mkdir()
        for case, rows in self.collisions("Sdk/probe"):
            for consumer in ("cache", "resolution"):
                with self.subTest(case=case, consumer=consumer):
                    workspace = self.root / f"{case}-{consumer}"
                    workspace.mkdir()
                    package = workspace / f"{stage2.SDK_ID}.0.5.600.nupkg"
                    nuspec = (
                        f"{stage2.SDK_ID}.nuspec",
                        f"<package><metadata><version>0.5.600</version></metadata></package>".encode(),
                    )
                    self.write_zip(package, [nuspec, *rows])
                    controller = object.__new__(stage2.Controller)
                    controller.stage1 = workspace
                    controller.writable = lambda *_: workspace / "packages"
                    controller.offline_feed = lambda *_: workspace / "feed"
                    controller.write_offline_config = lambda *_: None
                    controller.resolve_installed_dotnet = lambda: installed / "dotnet"
                    controller.stage_dotnet = lambda *_: workspace / "toolchain" / "dotnet"
                    controller.stage_toolchain = lambda *_: workspace / "toolchain"
                    controller.toolchain_manifests = {}
                    controller.evidence = workspace / "evidence"
                    controller.evidence.mkdir()
                    seed = (controller.seed_sdk_cache if consumer == "cache"
                            else controller.seed_sdk_resolution)
                    with self.assertRaisesRegex(stage2.CertificationError, "colliding archive"):
                        seed("stage-1", package)
                    if consumer == "cache":
                        self.assertFalse((workspace / "packages").exists())
                    else:
                        self.assertFalse(
                            (workspace / "toolchain" / "dotnet" / "sdk"
                             / stage2.TRUSTED_DOTNET_SDK_VERSION / "Sdks" / stage2.SDK_ID).exists())

    def test_dotnet_driver_rejects_collisions_before_extracting_any_member(self) -> None:
        prefix = f"sdk/{stage2.TRUSTED_DOTNET_SDK_VERSION}/Sdks/probe"
        ordinary = [
            ("dotnet", b"#!/bin/sh\nexit 0\n"), ("host/fxr.dll", b"host"),
            ("shared/core.dll", b"shared"), ("packs/ref.dll", b"packs"),
            (f"sdk/{stage2.TRUSTED_DOTNET_SDK_VERSION}/Sdks/marker.txt", b"sdk"),
        ]
        for case, rows in self.collisions(prefix):
            with self.subTest(case=case):
                package = self.root / f"{case}.tar.gz"
                with tarfile.open(package, "w:gz") as archive:
                    for name, data in ordinary + rows:
                        member = tarfile.TarInfo(name)
                        member.mode = 0o755 if name == "dotnet" else 0o644
                        if name.endswith("/"):
                            member.type = tarfile.DIRTYPE
                        else:
                            member.size = len(data)
                        archive.addfile(member, io.BytesIO(data))
                destination = self.root / f"extracted-{case}"
                digest = hashlib.sha256(package.read_bytes()).hexdigest()
                result = run_driver("--verify-dotnet-archive", package, digest, destination)
                self.assertEqual(2, result.returncode, result.stdout + result.stderr)
                self.assertIn("colliding archive", result.stderr)
                self.assertNotIn("Traceback", result.stderr)
                self.assertFalse(destination.exists())

    def test_valid_zip_parent_markers_and_single_normalized_paths_preserve_bytes(self) -> None:
        source = self.root / "source"
        source.mkdir()
        package = source / "example.1.0.0.nupkg"
        rows = [
            ("./lib//probe/a.dll", b"accepted"),
            ("lib/probe/", b""), ("lib/", b""), ("./", b""),
        ]
        self.write_zip(package, rows)
        (source / "example.1.0.0.nupkg.sha512").write_text(
            base64.b64encode(hashlib.sha512(package.read_bytes()).digest()).decode(),
            encoding="utf-8")
        destination = self.root / "extracted"
        result = run_driver("--verify-package-cache", source, destination)
        self.assertEqual(0, result.returncode, result.stdout + result.stderr)
        self.assertEqual(b"accepted", (destination / "lib/probe/a.dll").read_bytes())
        digest = hashlib.sha256()
        name, data = rows[0]
        encoded = name.encode()
        digest.update(len(encoded).to_bytes(4, "little"))
        digest.update(encoded)
        digest.update(len(data).to_bytes(8, "little"))
        digest.update(hashlib.sha256(data).digest())
        self.assertEqual(digest.hexdigest(), stage2.package_payload_hash(package))


class ArchiveFailureTests(unittest.TestCase):
    def setUp(self) -> None:
        self.root = REPO / "build" / f".stage2-archive-test-{self.id().rsplit('.', 1)[-1]}"
        remove_tree(self.root)
        self.root.mkdir()
        payload = b"".join(hashlib.sha256(index.to_bytes(4, "little")).digest()
                           for index in range(4096))
        tar_path = self.root / "truncated.tar.gz"
        with tarfile.open(tar_path, "w:gz") as archive:
            member = tarfile.TarInfo("dotnet")
            member.size = len(payload)
            archive.addfile(member, io.BytesIO(payload))
        data = tar_path.read_bytes()
        tar_path.write_bytes(data[:len(data) // 2])
        zip_path = self.root / "corrupt.nupkg"
        with zipfile.ZipFile(zip_path, "w", compression=zipfile.ZIP_DEFLATED) as archive:
            archive.writestr("Sdk/Sdk.props", payload)
        data = bytearray(zip_path.read_bytes())
        name_length, extra_length = struct.unpack_from("<HH", data, 26)
        offset = 30 + name_length + extra_length
        data[offset] = (data[offset] & ~0x06) | 0x06
        zip_path.write_bytes(data)
        truncated_zip = self.root / "truncated.nupkg"
        truncated_zip.write_bytes(data[:-30])
        self.archives = [("gzip-eof", tar_path), ("zip-deflate", zip_path),
                         ("zip-truncated", truncated_zip)]
        malformed = ["zip-encrypted", "zip-compression", "zip-utf8", "zip-lzma"]
        if getattr(zipfile, "zstd", None) is not None:
            malformed.append("zip-zstd")
        for name in malformed:
            package = self.root / f"{name}.nupkg"
            compression = (zipfile.ZIP_LZMA if name == "zip-lzma"
                           else zipfile.ZIP_ZSTANDARD if name == "zip-zstd"
                           else zipfile.ZIP_STORED)
            with zipfile.ZipFile(package, "w", compression=compression) as archive:
                archive.writestr("Sdk/Sdk.props", payload)
            data = bytearray(package.read_bytes())
            central = data.rindex(b"PK\x01\x02")
            if name == "zip-encrypted":
                for offset in (6, central + 8):
                    struct.pack_into("<H", data, offset,
                                     struct.unpack_from("<H", data, offset)[0] | 1)
            elif name == "zip-compression":
                for offset in (8, central + 10):
                    struct.pack_into("<H", data, offset, 99)
            elif name == "zip-utf8":
                for offset in (6, central + 8):
                    struct.pack_into("<H", data, offset,
                                     struct.unpack_from("<H", data, offset)[0] | 0x800)
                data[30] = data[central + 46] = 0xff
            elif name == "zip-lzma":
                name_length, extra_length = struct.unpack_from("<HH", data, 26)
                data[30 + name_length + extra_length + 4] = 0xff
            else:
                name_length, extra_length = struct.unpack_from("<HH", data, 26)
                data[30 + name_length + extra_length] = 0xff
            package.write_bytes(data)
            self.archives.append((name, package))
        if os.name != "nt" and os.geteuid() != 0:
            denied = self.root / "denied.tar.gz"
            denied.write_bytes(b"cannot read")
            denied.chmod(0)
            self.archives.append(("io-denied", denied))

    def tearDown(self) -> None:
        remove_tree(self.root)

    def test_archive_driver_errors_are_controlled(self) -> None:
        for name, archive in self.archives:
            with self.subTest(archive=name):
                if archive.suffix == ".gz":
                    digest = (hashlib.sha256(archive.read_bytes()).hexdigest()
                              if name != "io-denied" else "0" * 64)
                    result = run_driver(
                        "--verify-dotnet-archive", archive, digest, self.root / f"extract-{name}")
                else:
                    cache = self.root / f"cache-{name}"
                    cache.mkdir()
                    package = cache / "example.1.0.0.nupkg"
                    shutil.copy2(archive, package)
                    (cache / "example.1.0.0.nupkg.sha512").write_text(
                        base64.b64encode(hashlib.sha512(package.read_bytes()).digest()).decode(),
                        encoding="utf-8")
                    result = run_driver(
                        "--verify-package-cache", cache, self.root / f"extract-{name}")
                self.assertEqual(2, result.returncode, result.stdout + result.stderr)
                self.assertIn("selfhost-stage2:", result.stderr)
                self.assertNotIn("Traceback", result.stderr)

    def test_archive_errors_write_certification_failure_reports(self) -> None:
        import argparse

        for name, archive in self.archives:
            with self.subTest(archive=name):
                caller = self.root / f"caller-{name}"
                caller.mkdir()
                args = argparse.Namespace(
                    tree=caller, migrated_tree=None, bootstrap=archive,
                    package_cache=self.root / "cache", work=self.root / f"work-{name}",
                    dotnet_archive=archive if archive.suffix == ".gz" else None,
                    dotnet_archive_sha256=[hashlib.sha256(archive.read_bytes()).hexdigest()]
                    if name != "io-denied" else ["0" * 64],
                    config="Release", project=None, assembly=None, test=[],
                    test_adapter_sha256=[])
                controller = stage2.Controller(args)

                def preflight() -> None:
                    controller.reports.mkdir(parents=True)
                    if archive.suffix == ".gz":
                        controller.resolve_installed_dotnet()
                    else:
                        stage2.package_payload_hash(archive)

                controller.preflight = preflight
                self.assertEqual(2, controller.certify())
                report = json.loads(
                    (controller.reports / "stage2-report.json").read_text(encoding="utf-8"))
                self.assertFalse(report["certified"])
                self.assertTrue(report["error"])

    def test_package_readers_convert_archive_errors_to_certification_errors(self) -> None:
        for name, package in self.archives:
            if package.suffix != ".nupkg":
                continue
            for consumer in ("digest", "resolved", "cache"):
                with self.subTest(archive=name, consumer=consumer):
                    destination = self.root / f"direct-{name}-{consumer}"
                    with self.assertRaises(stage2.CertificationError):
                        if consumer == "digest":
                            stage2.package_payload_hash(package)
                        elif consumer == "resolved":
                            stage2.verify_resolved_sdk_payload(package, destination)
                        else:
                            source = self.root / f"source-{name}"
                            source.mkdir()
                            staged = source / "example.1.0.0.nupkg"
                            shutil.copy2(package, staged)
                            (source / "example.1.0.0.nupkg.sha512").write_text(
                                base64.b64encode(hashlib.sha512(staged.read_bytes()).digest()).decode(),
                                encoding="utf-8")
                            stage2.extract_verified_package(source, destination)

    def test_invalid_package_hash_encoding_is_controlled_and_reported(self) -> None:
        import argparse

        source = self.root / "invalid-hash-cache"
        source.mkdir()
        package = source / "example.1.0.0.nupkg"
        with zipfile.ZipFile(package, "w") as archive:
            archive.writestr("Sdk/Sdk.props", b"accepted")
        (source / "example.1.0.0.nupkg.sha512").write_bytes(b"\xff")
        result = run_driver("--verify-package-cache", source, self.root / "invalid-hash-cli")
        with self.subTest(consumer="driver"):
            self.assertEqual(2, result.returncode, result.stdout + result.stderr)
            self.assertIn("selfhost-stage2:", result.stderr)
            self.assertNotIn("Traceback", result.stderr)
        caller = self.root / "invalid-hash-caller"
        caller.mkdir()
        controller = stage2.Controller(argparse.Namespace(
            tree=caller, migrated_tree=None, bootstrap=package, package_cache=source,
            work=self.root / "invalid-hash-work", dotnet_archive=None,
            dotnet_archive_sha256=[], config="Release", project=None, assembly=None,
            test=[], test_adapter_sha256=[]))

        def preflight() -> None:
            controller.reports.mkdir(parents=True)
            stage2.extract_verified_package(source, self.root / "invalid-hash-direct")

        controller.preflight = preflight
        with self.subTest(consumer="controller"):
            self.assertEqual(2, controller.certify())
            report = json.loads((controller.reports / "stage2-report.json").read_text(encoding="utf-8"))
            self.assertFalse(report["certified"])
            self.assertTrue(report["error"])


class PostSetupMutationTests(unittest.TestCase):
    def setUp(self) -> None:
        suffix = self.id().rsplit(".", 1)[-1]
        self.root = REPO / "build" / f".stage2-mutation-test-{suffix}"
        remove_tree(self.root)
        self.root.mkdir()

    def tearDown(self) -> None:
        remove_tree(self.root)

    def plan(self, names: list[str]) -> Path:
        rows = []
        for name in names:
            path = self.root / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(name, encoding="utf-8")
            rows.append({
                "path": name,
                "mode": path.stat().st_mode & 0o7777,
                "size": path.stat().st_size,
                "sha256": hashlib.sha256(path.read_bytes()).hexdigest(),
            })
        plan = self.root.parent / f"{self.root.name}.json"
        plan.write_text(json.dumps({
            "ordinary": {"fixture": {"inputs": rows, "imports": []}},
        }), encoding="utf-8")
        self.addCleanup(plan.unlink, missing_ok=True)
        return plan

    def assert_mutation_rejected(self, name: str, delete: bool = False) -> None:
        names = [
            "App.gsproj", "hidden.targets", "reference.dll", "analyzer.dll",
            "generated.g.cs", "compiler.dll", "task.dll", "package.nupkg",
            "accepted-output.dll", "test-output.dll", "Tests.gsproj",
        ]
        plan = self.plan(names)
        target = self.root / name
        if delete:
            target.unlink()
        else:
            target.write_text("mutated", encoding="utf-8")
        result = run_driver("--verify-plan-files", plan)
        self.assertEqual(2, result.returncode)
        self.assertIn("frozen graph input changed", result.stderr)

    def test_post_dependency_and_test_setup_graph_changes_are_rejected(self) -> None:
        for name in ("App.gsproj", "hidden.targets", "Tests.gsproj"):
            with self.subTest(name=name):
                self.assert_mutation_rejected(name)
                remove_tree(self.root)
                self.root.mkdir()

    def test_destroyed_explicit_and_isolated_compilation_inputs_are_rejected(self) -> None:
        for name in ("reference.dll", "analyzer.dll", "generated.g.cs"):
            with self.subTest(name=name):
                self.assert_mutation_rejected(name, delete=True)
                remove_tree(self.root)
                self.root.mkdir()

    def test_replaced_toolchain_package_and_output_are_rejected(self) -> None:
        for name in (
            "compiler.dll", "task.dll", "package.nupkg", "accepted-output.dll",
            "test-output.dll",
        ):
            with self.subTest(name=name):
                self.assert_mutation_rejected(name)
                remove_tree(self.root)
                self.root.mkdir()


class PackageCacheTests(unittest.TestCase):
    def setUp(self) -> None:
        suffix = self.id().rsplit(".", 1)[-1]
        self.root = REPO / "build" / f".stage2-package-test-{suffix}"
        remove_tree(self.root)
        self.source = self.root / "source"
        self.destination = self.root / "destination"
        self.source.mkdir(parents=True)
        self.package = self.source / "example.1.0.0.nupkg"
        with zipfile.ZipFile(self.package, "w") as archive:
            archive.writestr("lib/net10.0/example.dll", b"accepted")
        self.content_hash = base64.b64encode(
            hashlib.sha512(self.package.read_bytes()).digest()).decode()
        (self.source / "example.1.0.0.nupkg.sha512").write_text(
            self.content_hash, encoding="utf-8")

    def tearDown(self) -> None:
        remove_tree(self.root)

    def test_verified_archive_replaces_untrusted_extracted_cache_files(self) -> None:
        (self.source / "lib").mkdir()
        (self.source / "lib" / "example.dll").write_bytes(b"forged")
        result = run_driver(
            "--verify-package-cache", self.source, self.destination)
        self.assertEqual(0, result.returncode, result.stdout + result.stderr)
        self.assertEqual(
            b"accepted",
            (self.destination / "lib/net10.0/example.dll").read_bytes())

    def test_changed_package_archive_commitment_is_rejected(self) -> None:
        self.package.write_bytes(self.package.read_bytes() + b"changed")
        result = run_driver(
            "--verify-package-cache", self.source, self.destination)
        self.assertEqual(2, result.returncode)
        self.assertIn("hash is invalid", result.stderr)

    def test_replaced_archive_and_sidecar_differ_from_lock_content_hash(self) -> None:
        signed_package = self.source / "signed.1.0.0.nupkg"
        shutil.copy2(self.package, signed_package)
        with zipfile.ZipFile(signed_package, "a") as archive:
            archive.writestr(".signature.p7s", b"SIGNATURE-BYTES")
        signed_raw_hash = base64.b64encode(
            hashlib.sha512(signed_package.read_bytes()).digest()).decode()
        self.assertNotEqual(self.content_hash, signed_raw_hash)
        signed_result = run_driver(
            "--verify-package-content", signed_package, self.content_hash,
            self.root / "signed-hash-work")
        self.assertEqual(
            0, signed_result.returncode,
            signed_result.stdout + signed_result.stderr)
        helper_dll = self.root / "signed-hash-work" / "bin" / "Adr0198.PackageContentHash.dll"
        self.assertTrue(helper_dll.is_file())

        class _ControllerHarness:
            stage1 = self.root
            stage2 = self.root

            def build_trusted_helper(
                _self, stage: str, project_name: str, assembly_name: str, label: str,
            ) -> Path:
                self.assertEqual("PackageContentHash.gsproj", project_name)
                self.assertEqual("Adr0198.PackageContentHash.dll", assembly_name)
                return helper_dll

            def environment(_self, stage: str) -> tuple[dict[str, str], list[Path]]:
                return dict(os.environ), [self.root]

            def stage_dotnet(_self, stage: str) -> Path:
                dotnet_exe = shutil.which("dotnet")
                assert dotnet_exe is not None
                return Path(dotnet_exe).parent

            def command_stdout(
                _self, stage: str, label: str, cwd: Path, cmd: list[str],
                identity: str, writable: list[Path], env: dict[str, str],
                read_only: list[Path],
            ) -> bytes:
                return subprocess.check_output(cmd, cwd=cwd, env=env)

        self.assertEqual(
            self.content_hash,
            stage2.Controller.package_content_hash(
                _ControllerHarness(), "stage-1", signed_package))  # type: ignore[arg-type]

        with zipfile.ZipFile(self.package, "w") as archive:
            archive.writestr("lib/net10.0/example.dll", b"forged")
        replacement_hash = base64.b64encode(
            hashlib.sha512(self.package.read_bytes()).digest()).decode()
        (self.source / "example.1.0.0.nupkg.sha512").write_text(
            replacement_hash, encoding="utf-8")
        self.assertNotEqual(
            self.content_hash,
            stage2.Controller.package_content_hash(
                _ControllerHarness(), "stage-1", self.package))  # type: ignore[arg-type]
        result = run_driver(
            "--verify-package-content", self.package, self.content_hash,
            self.root / "hash-work")
        self.assertEqual(2, result.returncode)
        self.assertIn("differs from the lock", result.stderr)


class ReproducibleDotnetAnchorTests(unittest.TestCase):
    def setUp(self) -> None:
        suffix = self.id().rsplit(".", 1)[-1]
        self.root = REPO / "build" / f".stage2-anchor-test-{suffix}"
        remove_tree(self.root)
        self.root.mkdir()

    def tearDown(self) -> None:
        remove_tree(self.root)

    SHARED_NETSTANDARD_PATH = "packs/NETStandard.Library.Ref/2.1.0/ref/netstandard2.1/netstandard.dll"
    SHARED_NETSTANDARD_BYTES = b"identical-netstandard-2.1-ref"

    def _build_tar_archive(
        self, path: Path, *, setuid: bool = False, extra_members: list[tuple[tarfile.TarInfo, bytes | None]] | None = None,
    ) -> bytes:
        with tarfile.open(path, "w:gz") as archive:
            for relative in stage2.TRUSTED_DOTNET_COMPONENTS:
                if relative == Path("dotnet"):
                    name = relative
                elif relative.parts[0] == "sdk":
                    name = relative / "Sdks" / "marker.txt"
                else:
                    name = relative / "marker.txt"
                data = b"pinned-" + relative.as_posix().encode()
                member = tarfile.TarInfo(name.as_posix())
                member.size = len(data)
                if relative == Path("dotnet"):
                    member.mode = 0o4755 if setuid else 0o755
                else:
                    member.mode = 0o644
                archive.addfile(member, io.BytesIO(data))
            shared = tarfile.TarInfo(self.SHARED_NETSTANDARD_PATH)
            shared.size = len(self.SHARED_NETSTANDARD_BYTES)
            shared.mode = 0o644
            archive.addfile(shared, io.BytesIO(self.SHARED_NETSTANDARD_BYTES))
            for member, payload in extra_members or []:
                archive.addfile(member, io.BytesIO(payload) if payload is not None else None)
        return path.read_bytes()

    def _build_zip_archive(self, path: Path, *, windows_exe: bool = True) -> bytes:
        with zipfile.ZipFile(path, "w") as archive:
            for relative in stage2.TRUSTED_DOTNET_COMPONENTS:
                if relative == Path("dotnet") and windows_exe:
                    arcname = "dotnet.exe"
                elif relative == Path("dotnet"):
                    arcname = "dotnet"
                elif relative.parts[0] == "sdk":
                    arcname = (relative / "Sdks" / "marker.txt").as_posix()
                else:
                    arcname = (relative / "marker.txt").as_posix()
                info = zipfile.ZipInfo(arcname)
                if arcname in {"dotnet", "dotnet.exe"}:
                    info.external_attr = 0o100755 << 16
                else:
                    info.external_attr = 0o100644 << 16
                archive.writestr(info, b"pinned-" + arcname.encode())
            shared_info = zipfile.ZipInfo(self.SHARED_NETSTANDARD_PATH)
            shared_info.external_attr = 0o100644 << 16
            archive.writestr(shared_info, self.SHARED_NETSTANDARD_BYTES)
        return path.read_bytes()

    def _build_supplementary_tar(
        self, path: Path, *,
        files: dict[str, bytes] | None = None,
    ) -> bytes:
        entries = files if files is not None else {
            "dotnet": b"should-not-overwrite-primary-dotnet",
            "sdk/10.0.405/Sdks/ignored.txt": b"should-not-be-extracted",
            "shared/Microsoft.NETCore.App/10.0.16/System.Private.CoreLib.dll": b"net10-runtime",
            "packs/Microsoft.NETCore.App.Ref/10.0.16/ref/net10.0/System.Runtime.dll": b"net10-ref",
            self.SHARED_NETSTANDARD_PATH: self.SHARED_NETSTANDARD_BYTES,
        }
        with tarfile.open(path, "w:gz") as archive:
            for name, data in sorted(entries.items()):
                member = tarfile.TarInfo(name)
                member.size = len(data)
                member.mode = 0o755 if name == "dotnet" else 0o644
                archive.addfile(member, io.BytesIO(data))
        return path.read_bytes()

    def _build_supplementary_zip(
        self, path: Path, *,
        files: dict[str, bytes] | None = None,
    ) -> bytes:
        entries = files if files is not None else {
            "dotnet.exe": b"should-not-overwrite-primary-dotnet",
            "sdk/10.0.405/Sdks/ignored.txt": b"should-not-be-extracted",
            "shared/Microsoft.NETCore.App/10.0.16/System.Private.CoreLib.dll": b"net10-runtime",
            "packs/Microsoft.NETCore.App.Ref/10.0.16/ref/net10.0/System.Runtime.dll": b"net10-ref",
            self.SHARED_NETSTANDARD_PATH: self.SHARED_NETSTANDARD_BYTES,
        }
        with zipfile.ZipFile(path, "w") as archive:
            for name, data in sorted(entries.items()):
                info = zipfile.ZipInfo(name)
                info.external_attr = (0o100755 if name == "dotnet.exe" else 0o100644) << 16
                archive.writestr(info, data)
        return path.read_bytes()

    def test_checked_in_dotnet_sdk_manifest_matches_global_json_and_rids(self) -> None:
        manifest = stage2.load_dotnet_sdk_manifest()
        global_json = json.loads((REPO / "global.json").read_text(encoding="utf-8"))
        self.assertEqual(global_json["sdk"]["version"], manifest["sdkVersion"])
        self.assertEqual(manifest["sdkVersion"], stage2.TRUSTED_DOTNET_SDK_VERSION)
        required_rids = {"linux-x64", "linux-arm64", "osx-arm64", "osx-x64", "win-x64"}
        self.assertTrue(required_rids.issubset(set(manifest["archives"])))
        for rid in required_rids:
            entry = manifest["archives"][rid]
            self.assertTrue(entry["url"].startswith("https://builds.dotnet.microsoft.com/"))
            self.assertRegex(entry["sha512"], r"^[0-9a-f]{128}$")
            self.assertIn(entry["sha512"], stage2.ALLOWED_DOTNET_ARCHIVE_SHA512S)
        self.assertIn("net10.0", manifest["supplementary"])
        net10 = manifest["supplementary"]["net10.0"]
        self.assertEqual(["shared", "packs"], net10["extractRoots"])
        self.assertIn("shared/Microsoft.NETCore.App/10.0.16", net10["requiredPaths"])
        self.assertIn("packs/Microsoft.NETCore.App.Ref/10.0.16", net10["requiredPaths"])
        self.assertTrue(required_rids.issubset(set(net10["archives"])))
        for rid in required_rids:
            entry = net10["archives"][rid]
            self.assertTrue(entry["url"].startswith("https://builds.dotnet.microsoft.com/"))
            self.assertRegex(entry["sha512"], r"^[0-9a-f]{128}$")

    def test_load_dotnet_sdk_manifest_rejects_malformed_inputs(self) -> None:
        base = {
            "schema": 1,
            "sdkVersion": "11.0.100",
            "archives": {
                "linux-x64": {
                    "name": "dotnet-sdk-11.0.100-linux-x64.tar.gz",
                    "url": "https://builds.dotnet.microsoft.com/dotnet/Sdk/11.0.100/dotnet-sdk-11.0.100-linux-x64.tar.gz",
                    "sha512": "a" * 128,
                },
            },
        }
        mutations = {
            "wrong schema": lambda d: d.update(schema=2),
            "bad sdkVersion": lambda d: d.update(sdkVersion="../evil"),
            "empty archives": lambda d: d.update(archives={}),
            "http url": lambda d: d["archives"]["linux-x64"].update(
                url="http://builds.dotnet.microsoft.com/sdk.tar.gz"),
            "unapproved host": lambda d: d["archives"]["linux-x64"].update(
                url="https://evil.example/sdk.tar.gz"),
            "url with query": lambda d: d["archives"]["linux-x64"].update(
                url="https://builds.dotnet.microsoft.com/sdk.tar.gz?token=secret"),
            "short sha512": lambda d: d["archives"]["linux-x64"].update(sha512="a" * 64),
            "uppercase sha512": lambda d: d["archives"]["linux-x64"].update(sha512="A" * 128),
            "traversal filename": lambda d: d["archives"]["linux-x64"].update(name="../sdk.tar.gz"),
            "bad sha256": lambda d: d["archives"]["linux-x64"].update(sha256="not-hex"),
            "forbidden supplementary extract root": lambda d: d.update(supplementary={
                "net10.0": {
                    "sdkVersion": "10.0.405",
                    "runtimeVersion": "10.0.16",
                    "extractRoots": ["sdk"],
                    "requiredPaths": ["sdk/10.0.405"],
                    "archives": d["archives"],
                },
            }),
            "supplementary required path outside extract root": lambda d: d.update(supplementary={
                "net10.0": {
                    "sdkVersion": "10.0.405",
                    "runtimeVersion": "10.0.16",
                    "extractRoots": ["packs"],
                    "requiredPaths": ["shared/Microsoft.NETCore.App/10.0.16"],
                    "archives": d["archives"],
                },
            }),
        }
        for label, mutate in mutations.items():
            doc = json.loads(json.dumps(base))
            mutate(doc)
            path = self.root / f"manifest-{label.replace(' ', '_')}.json"
            path.write_text(json.dumps(doc), encoding="utf-8")
            with self.subTest(label):
                with self.assertRaises(stage2.CertificationError):
                    stage2.load_dotnet_sdk_manifest(path)

    def test_acquire_pinned_dotnet_archive_downloads_verifies_caches_and_rejects_tampering(self) -> None:
        source_archive = self.root / "source.tar.gz"
        payload = self._build_tar_archive(source_archive)
        sha512 = hashlib.sha512(payload).hexdigest()
        sha256 = hashlib.sha256(payload).hexdigest()
        url = "https://builds.dotnet.microsoft.com/dotnet/Sdk/11.0.100/dotnet-sdk-11.0.100-linux-x64.tar.gz"
        manifest = {
            "schema": 1,
            "sdkVersion": stage2.TRUSTED_DOTNET_SDK_VERSION,
            "archives": {
                "linux-x64": {
                    "name": "dotnet-sdk-11.0.100-linux-x64.tar.gz",
                    "url": url,
                    "sha512": sha512,
                },
            },
        }

        class _FakeResponse(io.BytesIO):
            def __init__(self, data: bytes, final_url: str) -> None:
                super().__init__(data)
                self._final_url = final_url

            def geturl(self) -> str:
                return self._final_url

        class _FakeOpener:
            def __init__(self, data: bytes, final_url: str = url) -> None:
                self.data = data
                self.final_url = final_url
                self.calls = 0

            def open(self, req, timeout: int = 300):  # noqa: ANN001
                self.calls += 1
                return _FakeResponse(self.data, self.final_url)

        # 1. Valid download writes read-only 0o400 archive and returns exact provenance.
        dest = self.root / "acquired" / "dotnet-sdk.tar.gz"
        opener = _FakeOpener(payload)
        provenance = stage2.acquire_pinned_dotnet_archive(
            dest, rid="linux-x64", manifest=manifest, opener=opener)
        self.assertEqual(1, opener.calls)
        self.assertFalse(provenance["cached"])
        self.assertEqual(sha512, provenance["sha512"])
        self.assertEqual(sha256, provenance["sha256"])
        self.assertEqual(0o400, dest.stat().st_mode & 0o777)
        self.assertEqual(payload, dest.read_bytes())

        # 2. Offline reuse of verified archive makes ZERO network calls.
        class _FailIfNetworkCalled:
            def open(self, req, timeout: int = 300):  # noqa: ANN001
                raise AssertionError("network must not be called for verified cached archive")

        cached = stage2.acquire_pinned_dotnet_archive(
            dest, rid="linux-x64", manifest=manifest, opener=_FailIfNetworkCalled())
        self.assertTrue(cached["cached"])
        self.assertEqual(sha512, cached["sha512"])

        # 3. Tampered cached archive fails closed without overwriting.
        dest.chmod(0o600)
        tampered_bytes = payload[:-1] + bytes([payload[-1] ^ 0x01])
        dest.write_bytes(tampered_bytes)
        with self.assertRaisesRegex(stage2.CertificationError, "cached dotnet archive does not match"):
            stage2.acquire_pinned_dotnet_archive(
                dest, rid="linux-x64", manifest=manifest, opener=_FakeOpener(payload))
        self.assertEqual(tampered_bytes, dest.read_bytes())

        # 4. Tampered download stream fails closed and leaves no destination or .part file.
        bad_dest = self.root / "bad-download" / "dotnet-sdk.tar.gz"
        with self.assertRaisesRegex(stage2.CertificationError, "downloaded dotnet archive hash does not match"):
            stage2.acquire_pinned_dotnet_archive(
                bad_dest, rid="linux-x64", manifest=manifest, opener=_FakeOpener(tampered_bytes))
        self.assertFalse(bad_dest.exists())
        self.assertEqual([], list(bad_dest.parent.glob("*")))

        # 5. Redirect / final URL outside approved Microsoft HTTPS hosts is rejected.
        redir_dest = self.root / "bad-redirect" / "dotnet-sdk.tar.gz"
        with self.assertRaisesRegex(stage2.CertificationError, "HTTPS on an approved host"):
            stage2.acquire_pinned_dotnet_archive(
                redir_dest, rid="linux-x64", manifest=manifest,
                opener=_FakeOpener(payload, final_url="https://attacker.example/dotnet.tar.gz"))
        self.assertFalse(redir_dest.exists())
        handler = stage2._StrictDotnetRedirectHandler()
        with self.assertRaisesRegex(stage2.CertificationError, "HTTPS on an approved host"):
            handler.redirect_request(None, None, 302, "Found", {}, "http://builds.dotnet.microsoft.com/sdk.tar.gz")

    def test_extract_verified_dotnet_archive_supports_sha512_zip_strips_setuid_and_rejects_escapes(self) -> None:
        # Tar with setuid bit -> verified by SHA-512, setuid stripped to 0o755.
        tar_path = self.root / "setuid-sdk.tar.gz"
        tar_bytes = self._build_tar_archive(tar_path, setuid=True)
        tar_sha512 = hashlib.sha512(tar_bytes).hexdigest()
        tar_dest = self.root / "extracted-tar"
        tar_exe = stage2.extract_verified_dotnet_archive(
            tar_path, tar_dest, allowed_sha512={tar_sha512})
        self.assertEqual(tar_dest / "dotnet", tar_exe)
        self.assertEqual(0o755, tar_exe.stat().st_mode & 0o7777)

        # CLI --verify-dotnet-archive accepts 128-char SHA-512 directly.
        cli_dest = self.root / "cli-sha512-extract"
        cli_ok = run_driver("--verify-dotnet-archive", tar_path, tar_sha512, cli_dest)
        self.assertEqual(0, cli_ok.returncode, cli_ok.stdout + cli_ok.stderr)
        self.assertEqual(str(cli_dest.resolve() / "dotnet"), json.loads(cli_ok.stdout)["dotnet"])

        # Windows ZIP archive with dotnet.exe -> verified by SHA-512 and extracted cleanly.
        zip_path = self.root / "dotnet-sdk-11.0.100-win-x64.zip"
        zip_bytes = self._build_zip_archive(zip_path, windows_exe=True)
        zip_sha512 = hashlib.sha512(zip_bytes).hexdigest()
        zip_dest = self.root / "extracted-zip"
        zip_exe = stage2.extract_verified_dotnet_archive(
            zip_path, zip_dest, allowed_sha512={zip_sha512})
        self.assertEqual(zip_dest / "dotnet.exe", zip_exe)
        self.assertEqual(b"pinned-dotnet.exe", zip_exe.read_bytes())

        # Unsafe tar members (traversal, absolute path, symlink, hardlink) rejected before extraction.
        traversal = tarfile.TarInfo("../escape.txt")
        traversal.size = 4
        absolute = tarfile.TarInfo("/etc/evil")
        absolute.size = 4
        symlink = tarfile.TarInfo("host/link")
        symlink.type = tarfile.SYMTYPE
        symlink.linkname = "/etc/passwd"
        hardlink = tarfile.TarInfo("host/hard")
        hardlink.type = tarfile.LNKTYPE
        hardlink.linkname = "dotnet"

        for label, extra in (
            ("traversal", [(traversal, b"evil")]),
            ("absolute", [(absolute, b"evil")]),
            ("symlink", [(symlink, None)]),
            ("hardlink", [(hardlink, None)]),
        ):
            with self.subTest(label):
                evil_tar = self.root / f"evil-{label}.tar.gz"
                evil_bytes = self._build_tar_archive(evil_tar, extra_members=extra)
                evil_sha512 = hashlib.sha512(evil_bytes).hexdigest()
                evil_dest = self.root / f"evil-extract-{label}"
                with self.assertRaises(stage2.CertificationError):
                    stage2.extract_verified_dotnet_archive(
                        evil_tar, evil_dest, allowed_sha512={evil_sha512})
                self.assertFalse(evil_dest.exists())

    def test_supplementary_net10_overlay_supplies_runtime_and_packs_without_overwriting_primary(self) -> None:
        primary_path = self.root / "dotnet-sdk-11.0.100-linux-x64.tar.gz"
        primary_bytes = self._build_tar_archive(primary_path)
        primary_sha512 = hashlib.sha512(primary_bytes).hexdigest()

        extra_path = self.root / "dotnet-sdk-10.0.405-linux-x64.tar.gz"
        extra_bytes = self._build_supplementary_tar(extra_path)
        extra_sha512 = hashlib.sha512(extra_bytes).hexdigest()

        # Valid overlay adds shared/10.0.16 and packs/10.0.16, accepts byte-identical
        # shared packs/NETStandard.Library.Ref/2.1.0 without overwriting, and preserves dotnet/sdk.
        for fmt in ("tar", "zip"):
            with self.subTest(format=fmt):
                if fmt == "tar":
                    p_path = primary_path
                    p_sha512 = primary_sha512
                    e_path = extra_path
                    e_sha512 = extra_sha512
                    expected_host = b"pinned-dotnet"
                else:
                    p_path = self.root / "dotnet-sdk-11.0.100-win-x64.zip"
                    p_sha512 = hashlib.sha512(self._build_zip_archive(p_path)).hexdigest()
                    e_path = self.root / "dotnet-sdk-10.0.405-win-x64.zip"
                    e_sha512 = hashlib.sha512(self._build_supplementary_zip(e_path)).hexdigest()
                    expected_host = b"pinned-dotnet.exe"
                dest = self.root / f"combined-root-{fmt}"
                exe = stage2.extract_verified_dotnet_archive(
                    p_path, dest, allowed_sha512={p_sha512},
                    supplementary_archives=[{
                        "archive": e_path,
                        "allowed_sha512": {e_sha512},
                        "extract_roots": ("shared", "packs"),
                        "required_paths": (
                            "shared/Microsoft.NETCore.App/10.0.16",
                            "packs/Microsoft.NETCore.App.Ref/10.0.16",
                        ),
                    }],
                )
                self.assertEqual(expected_host, exe.read_bytes())
                self.assertFalse((dest / "sdk" / "10.0.405").exists())
                self.assertTrue((dest / "sdk" / stage2.TRUSTED_DOTNET_SDK_VERSION / "Sdks" / "marker.txt").is_file())
                self.assertEqual(
                    self.SHARED_NETSTANDARD_BYTES,
                    (dest / self.SHARED_NETSTANDARD_PATH).read_bytes())
                self.assertEqual(
                    b"net10-runtime",
                    (dest / "shared/Microsoft.NETCore.App/10.0.16/System.Private.CoreLib.dll").read_bytes())
                self.assertEqual(
                    b"net10-ref",
                    (dest / "packs/Microsoft.NETCore.App.Ref/10.0.16/ref/net10.0/System.Runtime.dll").read_bytes())

                # Verify byte-identical file is NOT overwritten (inode preserved) and symlinks are rejected.
                symlink_dest = self.root / f"symlink-overlay-{fmt}"
                stage2.extract_verified_dotnet_archive(p_path, symlink_dest, allowed_sha512={p_sha512})
                shared_file = symlink_dest / self.SHARED_NETSTANDARD_PATH
                original_ino = shared_file.stat().st_ino
                stage2.overlay_verified_dotnet_archive(
                    e_path, symlink_dest, allowed_sha512={e_sha512},
                    extract_roots=("shared", "packs"),
                )
                self.assertEqual(original_ino, shared_file.stat().st_ino)

                # Symlink at colliding path MUST be rejected even when target bytes are identical.
                real_target = self.root / f"real-netstandard-{fmt}.dll"
                real_target.write_bytes(self.SHARED_NETSTANDARD_BYTES)
                shared_file.unlink()
                shared_file.symlink_to(real_target)
                with self.assertRaisesRegex(stage2.CertificationError, "symbolic link"):
                    stage2.overlay_verified_dotnet_archive(
                        e_path, symlink_dest, allowed_sha512={e_sha512},
                        snapshot_path=self.root / f"snap-symlink-{fmt}.archive",
                        extract_roots=("shared", "packs"),
                    )

                # Differing content at shared path MUST be rejected in both tar and zip.
                diff_path = self.root / f"diff-extra-{fmt}.{'zip' if fmt == 'zip' else 'tar.gz'}"
                diff_files = {self.SHARED_NETSTANDARD_PATH: b"tampered-netstandard-bytes"}
                diff_bytes = (
                    self._build_supplementary_zip(diff_path, files=diff_files)
                    if fmt == "zip"
                    else self._build_supplementary_tar(diff_path, files=diff_files)
                )
                diff_sha512 = hashlib.sha512(diff_bytes).hexdigest()
                diff_dest = self.root / f"diff-dest-{fmt}"
                with self.assertRaisesRegex(stage2.CertificationError, "collides with differing existing file"):
                    stage2.extract_verified_dotnet_archive(
                        p_path, diff_dest, allowed_sha512={p_sha512},
                        supplementary_archives=[{
                            "archive": diff_path,
                            "allowed_sha512": {diff_sha512},
                            "extract_roots": ("shared", "packs"),
                        }],
                    )
                self.assertFalse(diff_dest.exists())

        # Tampered supplementary archive hash fails closed and cleans up destination.
        bad_hash_dest = self.root / "bad-extra-hash"
        with self.assertRaisesRegex(stage2.CertificationError, "hash is not in the approved set"):
            stage2.extract_verified_dotnet_archive(
                primary_path, bad_hash_dest, allowed_sha512={primary_sha512},
                supplementary_archives=[{
                    "archive": extra_path,
                    "allowed_sha512": {"0" * 128},
                    "extract_roots": ("shared", "packs"),
                }],
            )
        self.assertFalse(bad_hash_dest.exists())

        # Supplementary archive colliding with an existing primary file fails closed.
        colliding_path = self.root / "colliding-extra.tar.gz"
        colliding_bytes = self._build_supplementary_tar(
            colliding_path, files={"shared/marker.txt": b"overwrites-primary"})
        colliding_sha512 = hashlib.sha512(colliding_bytes).hexdigest()
        collide_dest = self.root / "colliding-dest"
        with self.assertRaisesRegex(stage2.CertificationError, "collides with differing existing file"):
            stage2.extract_verified_dotnet_archive(
                primary_path, collide_dest, allowed_sha512={primary_sha512},
                supplementary_archives=[{
                    "archive": colliding_path,
                    "allowed_sha512": {colliding_sha512},
                    "extract_roots": ("shared", "packs"),
                }],
            )
        self.assertFalse(collide_dest.exists())

        # Missing required path in supplementary archive fails closed.
        incomplete_path = self.root / "incomplete-extra.tar.gz"
        incomplete_bytes = self._build_supplementary_tar(
            incomplete_path, files={"shared/Microsoft.NETCore.App/10.0.16/core.dll": b"only-runtime"})
        incomplete_sha512 = hashlib.sha512(incomplete_bytes).hexdigest()
        incomplete_dest = self.root / "incomplete-dest"
        with self.assertRaisesRegex(stage2.CertificationError, "did not provide required path"):
            stage2.extract_verified_dotnet_archive(
                primary_path, incomplete_dest, allowed_sha512={primary_sha512},
                supplementary_archives=[{
                    "archive": incomplete_path,
                    "allowed_sha512": {incomplete_sha512},
                    "extract_roots": ("shared", "packs"),
                    "required_paths": (
                        "shared/Microsoft.NETCore.App/10.0.16",
                        "packs/Microsoft.NETCore.App.Ref/10.0.16",
                    ),
                }],
            )
        self.assertFalse(incomplete_dest.exists())

    def test_controller_reproducible_manifest_pin_fetch_and_probe(self) -> None:
        archive_path = self.root / "dotnet-sdk-11.0.100-linux-x64.tar.gz"
        archive_bytes = self._build_tar_archive(archive_path)
        sha512 = hashlib.sha512(archive_bytes).hexdigest()
        sha256 = hashlib.sha256(archive_bytes).hexdigest()

        extra_path = self.root / "dotnet-sdk-10.0.405-linux-x64.tar.gz"
        extra_bytes = self._build_supplementary_tar(extra_path)
        extra_sha512 = hashlib.sha512(extra_bytes).hexdigest()
        extra_sha256 = hashlib.sha256(extra_bytes).hexdigest()

        # Without --dotnet-archive-sha256, an unpinned archive is rejected by --probe-toolchain.
        unpinned_probe = run_driver(
            "--probe-toolchain", "--dotnet-archive", archive_path, "--dotnet-rid", "linux-x64")
        self.assertEqual(2, unpinned_probe.returncode)
        self.assertIn("does not match pinned manifest", unpinned_probe.stderr)

        # With explicit --dotnet-archive-sha512 + --dotnet-extra-archive-sha512, --probe-toolchain succeeds offline.
        explicit_probe = run_driver(
            "--probe-toolchain", "--dotnet-archive", archive_path,
            "--dotnet-archive-sha512", sha512,
            "--dotnet-extra-archive", extra_path,
            "--dotnet-extra-archive-sha512", extra_sha512)
        self.assertEqual(0, explicit_probe.returncode, explicit_probe.stdout + explicit_probe.stderr)
        probed = json.loads(explicit_probe.stdout)
        self.assertEqual("explicit-hash", probed["trustAnchor"])
        self.assertEqual(sha512, probed["sha512"])
        self.assertEqual(sha256, probed["sha256"])
        self.assertEqual(1, len(probed["supplementaryArchives"]))
        self.assertEqual(extra_sha512, probed["supplementaryArchives"][0]["sha512"])

        bootstrap = self.root / f"{stage2.SDK_ID}.0.6.73.nupkg"
        with zipfile.ZipFile(bootstrap, "w") as zf:
            zf.writestr(
                f"{stage2.SDK_ID}.nuspec",
                f"<package><metadata><id>{stage2.SDK_ID}</id><version>0.6.73</version></metadata></package>",
            )
            zf.writestr("Sdk/Sdk.props", "<Project />")
            zf.writestr("Sdk/Sdk.targets", "<Project />")
            zf.writestr("tools/net10.0/any/gsc.dll", "compiler")

        caller = self.root / "caller"
        caller.mkdir()
        pkg_cache = self.root / "pkg-cache"
        pkg_cache.mkdir()

        import argparse
        from unittest import mock

        fake_manifest = {
            "schema": 1,
            "sdkVersion": stage2.TRUSTED_DOTNET_SDK_VERSION,
            "archives": {
                "linux-x64": {
                    "name": archive_path.name,
                    "url": "https://builds.dotnet.microsoft.com/dotnet/Sdk/11.0.100/dotnet-sdk-11.0.100-linux-x64.tar.gz",
                    "sha512": sha512,
                },
            },
            "supplementary": {
                "net10.0": {
                    "sdkVersion": "10.0.405",
                    "runtimeVersion": "10.0.16",
                    "extractRoots": ["shared", "packs"],
                    "requiredPaths": [
                        "shared/Microsoft.NETCore.App/10.0.16",
                        "packs/Microsoft.NETCore.App.Ref/10.0.16",
                    ],
                    "archives": {
                        "linux-x64": {
                            "name": extra_path.name,
                            "url": "https://builds.dotnet.microsoft.com/dotnet/Sdk/10.0.405/dotnet-sdk-10.0.405-linux-x64.tar.gz",
                            "sha512": extra_sha512,
                        },
                    },
                },
            },
        }

        # Mutual exclusion: --dotnet-archive + --fetch-dotnet-archive fails preflight.
        bad_args = argparse.Namespace(
            tree=caller, migrated_tree=None, bootstrap=bootstrap, package_cache=pkg_cache,
            work=self.root / "work-conflict", dotnet_archive=archive_path,
            dotnet_extra_archive=[], fetch_dotnet_archive=True, dotnet_rid="linux-x64",
            dotnet_archive_cache=None, dotnet_archive_sha256=[], dotnet_archive_sha512=[],
            dotnet_extra_archive_sha256=[], dotnet_extra_archive_sha512=[],
            dotnet_host_sha256=[], dotnet_root_manifest_sha256=[],
            allow_system_dotnet_manifest=False, config="Release", project=None, assembly=None,
            test=["test/Core.Tests/Core.Tests.gsproj"], test_adapter_sha256=[],
            test_env=[], stage1_version=None, min_tests=[], command_timeout=900,
        )
        with self.assertRaisesRegex(stage2.CertificationError, "either --dotnet-archive or --fetch-dotnet-archive"):
            stage2.Controller(bad_args).preflight()

        # --fetch-dotnet-archive cannot be combined with explicit --dotnet-archive-sha256.
        mixed_args = argparse.Namespace(**{
            **vars(bad_args),
            "work": self.root / "work-mixed",
            "dotnet_archive": None,
            "fetch_dotnet_archive": True,
            "dotnet_archive_sha256": [sha256],
        })
        with self.assertRaisesRegex(stage2.CertificationError, "cannot be combined"):
            stage2.Controller(mixed_args).preflight()

        # Offline --dotnet-archive without explicit hash flags fails closed on unpinned archive.
        offline_args = argparse.Namespace(**{
            **vars(bad_args),
            "work": self.root / "work-offline-unpinned",
            "dotnet_archive": archive_path,
            "fetch_dotnet_archive": False,
        })
        offline_unpinned = stage2.Controller(offline_args)
        offline_unpinned.preflight()
        with self.assertRaisesRegex(stage2.CertificationError, "missing pinned supplementary"):
            offline_unpinned.resolve_installed_dotnet()

        # Offline --dotnet-archive matching manifest WITHOUT declared supplementary archive fails closed.
        missing_extra_args = argparse.Namespace(**{
            **vars(offline_args),
            "work": self.root / "work-offline-missing-extra",
        })
        with mock.patch.object(stage2, "load_dotnet_sdk_manifest", return_value=fake_manifest):
            missing_extra = stage2.Controller(missing_extra_args)
            missing_extra.preflight()
            with self.assertRaisesRegex(stage2.CertificationError, "missing pinned supplementary"):
                missing_extra.resolve_installed_dotnet()

        # Offline --dotnet-archive + --dotnet-extra-archive matching manifest succeeds and overlays net10.0.
        offline_pinned_args = argparse.Namespace(**{
            **vars(offline_args),
            "work": self.root / "work-offline-pinned",
            "dotnet_extra_archive": [extra_path],
        })
        with mock.patch.object(stage2, "load_dotnet_sdk_manifest", return_value=fake_manifest):
            offline_pinned = stage2.Controller(offline_pinned_args)
            offline_pinned.preflight()
            offline_pinned.seed_sdk_resolution("stage-1", offline_pinned.bootstrap)
            self.assertEqual("pinned-manifest", offline_pinned.report["dotnetArchive"]["trustAnchor"])
            self.assertEqual(sha512, offline_pinned.report["dotnetArchive"]["sha512"])
            self.assertEqual(
                extra_sha512,
                offline_pinned.report["dotnetArchive"]["supplementaryArchives"][0]["sha512"])
            self.assertTrue(
                (offline_pinned.stage_dotnet("stage-1")
                 / "packs/Microsoft.NETCore.App.Ref/10.0.16/ref/net10.0/System.Runtime.dll").is_file())
            self.assertTrue(
                (offline_pinned.stage_dotnet("stage-1")
                 / "shared/Microsoft.NETCore.App/10.0.16/System.Private.CoreLib.dll").is_file())

        # --fetch-dotnet-archive with verified --dotnet-archive-cache runs completely offline,
        # acquires both primary + net10.0 supplementary archives, and records full provenance.
        archive_cache = self.root / "sdk-archive-cache"
        archive_cache.mkdir()
        (archive_cache / archive_path.name).write_bytes(archive_bytes)
        (archive_cache / extra_path.name).write_bytes(extra_bytes)
        fetch_args = argparse.Namespace(**{
            **vars(bad_args),
            "work": self.root / "work-fetch",
            "dotnet_archive": None,
            "fetch_dotnet_archive": True,
            "dotnet_archive_cache": archive_cache,
        })
        with mock.patch.object(stage2, "load_dotnet_sdk_manifest", return_value=fake_manifest):
            controller = stage2.Controller(fetch_args)
            controller.preflight()
            seeded = controller.seed_sdk_resolution("stage-1", controller.bootstrap)
            self.assertEqual("0.6.73", seeded["version"])
            archive_report = controller.report["dotnetArchive"]
            self.assertEqual("pinned-manifest", archive_report["trustAnchor"])
            self.assertEqual("linux-x64", archive_report["rid"])
            self.assertEqual(stage2.TRUSTED_DOTNET_SDK_VERSION, archive_report["sdkVersion"])
            self.assertEqual(sha512, archive_report["sha512"])
            self.assertEqual(sha256, archive_report["sha256"])
            self.assertTrue(Path(archive_report["path"]).is_file())
            self.assertEqual(1, len(archive_report["supplementaryArchives"]))
            sub = archive_report["supplementaryArchives"][0]
            self.assertEqual("net10.0", sub["label"])
            self.assertEqual("10.0.405", sub["sdkVersion"])
            self.assertEqual("10.0.16", sub["runtimeVersion"])
            self.assertEqual(extra_sha512, sub["sha512"])
            self.assertEqual(extra_sha256, sub["sha256"])
            self.assertTrue(Path(sub["path"]).is_file())

    def test_selfhost_stage2_workflow_is_manual_and_targets_hosted_gsharp_tree(self) -> None:
        workflow_path = REPO / ".github" / "workflows" / "selfhost-stage2.yml"
        self.assertTrue(workflow_path.is_file())
        text = workflow_path.read_text(encoding="utf-8")
        self.assertIn("workflow_dispatch:", text)
        self.assertNotIn("pull_request:", text)
        self.assertNotIn("schedule:", text)
        self.assertIn("default: 'ubuntu-latest'", text)
        self.assertIn("timeout-minutes: 330", text)
        self.assertIn("contents: read", text)
        # Finding 1: disable AppArmor userns restriction before probing bubblewrap.
        apparmor_idx = text.index("kernel.apparmor_restrict_unprivileged_userns=0")
        bwrap_probe_idx = text.index("bwrap --ro-bind / / --unshare-user --unshare-pid --unshare-net true")
        self.assertLess(apparmor_idx, bwrap_probe_idx)
        # Finding 2: create $work parent before invoking controller with --work "$work/controller".
        mkdir_work_idx = text.index('mkdir -p "$work"')
        work_flag_idx = text.index('--work "$work/controller"')
        self.assertLess(mkdir_work_idx, work_flag_idx)
        # Finding 3: acquire and pass net10.0 supplementary runtime/targeting-pack archive.
        self.assertIn("--acquire-dotnet-archive", text)
        self.assertIn("--acquire-dotnet-extra-archive net10.0", text)
        self.assertIn("--dotnet-extra-archive", text)
        self.assertIn("--tree .", text)
        self.assertIn("--require-dotnet-archive", text)
        self.assertNotIn("run-selfhost-stage2-certification.sh", text)

    def test_real_repository_stage2_projects_and_imports_pass_validation(self) -> None:
        # Walk the real repository's stage-2 participating project closure and validate
        # every project and evaluated repository import against the controller's allowlists.
        root_projects = [
            REPO / "src/Core/Core.gsproj",
            REPO / "src/Compiler/Compiler.gsproj",
            REPO / "test/Core.Tests/Core.Tests.gsproj",
            REPO / "test/Compiler.Tests/Compiler.Tests.gsproj",
            *(REPO / path for path in stage2.PACK_DEPENDENCIES if (REPO / path).is_file()),
        ]
        closure: set[Path] = set()
        queue = list(root_projects)
        while queue:
            proj = queue.pop(0).resolve()
            if proj in closure or not proj.is_file():
                continue
            closure.add(proj)
            root_xml = ET.parse(proj).getroot()
            for element in root_xml.iter():
                if element.tag.rsplit("}", 1)[-1] == "ProjectReference":
                    include = element.attrib.get("Include", "").replace("\\", "/")
                    if include:
                        queue.append((proj.parent / include).resolve())
        self.assertGreaterEqual(len(closure), len(root_projects))
        for proj in sorted(closure):
            with self.subTest(project=proj.relative_to(REPO).as_posix()):
                stage2.inspect_project_xml(REPO, proj)

        evaluated_imports: set[Path] = {
            REPO / "Directory.Build.props",
            REPO / "Directory.Build.targets",
            REPO / "build/gsharp.build.props",
            REPO / "build/gsharp.build.targets",
            REPO / "build/gsharp.props",
            REPO / "build/notest.targets",
            REPO / "build/sdk-publish.targets",
            REPO / "src/Sdk/Gsharp.NET.Sdk/build/Gsharp.NET.SourceLink.targets",
            REPO / "test/Directory.Build.props",
            REPO / "test/Directory.Build.targets",
            REPO / "tools/Directory.Build.props",
        }
        preprocess_out = self.root / "preprocess.xml"
        for proj in root_projects:
            result = subprocess.run(
                [
                    "dotnet", "msbuild", str(proj),
                    f"-preprocess:{preprocess_out}", "-nologo",
                    "-p:Configuration=Release", "-nodeReuse:false",
                ],
                cwd=REPO, capture_output=True,
                env={**os.environ, "MSBUILDDISABLENODEREUSE": "1",
                     "DOTNET_CLI_DO_NOT_USE_MSBUILD_SERVER": "1"},
            )
            self.assertEqual(
                0, result.returncode,
                f"msbuild -preprocess failed for {proj.relative_to(REPO)}: "
                + result.stdout.decode(errors="replace") + result.stderr.decode(errors="replace"),
            )
            for path_text in stage2.preprocessed_import_paths(preprocess_out.read_bytes()):
                candidate = Path(path_text).resolve()
                if stage2.contains(REPO, candidate) and candidate != proj.resolve():
                    evaluated_imports.add(candidate)

        self.assertIn(REPO / "build/gsharp.build.targets", evaluated_imports)
        self.assertIn(REPO / "build/sdk-publish.targets", evaluated_imports)
        for imp in sorted(evaluated_imports):
            with self.subTest(repo_import=imp.relative_to(REPO).as_posix()):
                stage2.inspect_repository_import(REPO, imp, external=False)

        # Negative witness: tampering one byte of _GsharpInitializeRepositoryVersion MUST fail closed.
        tampered_tree = self.root / "tampered-repo"
        tampered_targets = tampered_tree / "build/gsharp.build.targets"
        tampered_targets.parent.mkdir(parents=True)
        original_targets = (REPO / "build/gsharp.build.targets").read_text(encoding="utf-8")
        self.assertIn("_GsharpInitializeRepositoryVersion", original_targets)
        tampered_targets.write_text(
            original_targets.replace(
                'BeforeTargets="PrepareForBuild"',
                'BeforeTargets="CoreCompile"',
                1,
            ),
            encoding="utf-8",
        )
        with self.assertRaisesRegex(
            stage2.CertificationError,
            "unmodeled imported target definition '_GsharpInitializeRepositoryVersion'",
        ):
            stage2.inspect_repository_import(tampered_tree, tampered_targets, external=False)

        # Finding PRRT_kwDOCzQNb87FVQNX: base_properties() must clear
        # GsharpCompilerPackRuntimeIdentifiers for Gsharp.NET.Sdk.Compiler.gsproj so
        # GsharpPackCompilerRids suppresses nested RID publishes during isolated certification.
        import argparse
        compiler_pack_proj = Path("src/Sdk/Gsharp.NET.Sdk.Compiler/Gsharp.NET.Sdk.Compiler.gsproj")
        dummy_bootstrap = self.root / "Gsharp.NET.Sdk.0.6.73.nupkg"
        dummy_bootstrap.write_bytes(b"")
        dummy_cache = self.root / "pkg-cache"
        dummy_cache.mkdir()
        props_args = argparse.Namespace(
            tree=REPO, migrated_tree=None, bootstrap=dummy_bootstrap,
            package_cache=dummy_cache, work=self.root / "props-work",
            dotnet_archive=None, dotnet_extra_archive=[], fetch_dotnet_archive=False,
            dotnet_rid=None, dotnet_archive_cache=None, dotnet_archive_sha256=[],
            dotnet_archive_sha512=[], dotnet_extra_archive_sha256=[],
            dotnet_extra_archive_sha512=[], dotnet_host_sha256=[],
            dotnet_root_manifest_sha256=[], allow_system_dotnet_manifest=False,
            config="Release", project=None, assembly=None,
            test=["test/Core.Tests/Core.Tests.gsproj"], test_adapter_sha256=[],
            test_env=[], stage1_version=None, min_tests=[], command_timeout=900,
        )
        props_controller = stage2.Controller(props_args)
        compiler_pack_props = props_controller.base_properties("stage-1", compiler_pack_proj)
        self.assertIn("GsharpCompilerPackRuntimeIdentifiers", compiler_pack_props)
        self.assertEqual("", compiler_pack_props["GsharpCompilerPackRuntimeIdentifiers"])
        self.assertIn("gsharpcompilerpackruntimeidentifiers", stage2.PROTECTED_PROPERTIES)
        # Prove with real MSBuild evaluation that the global property empties
        # GsharpCompilerPackRuntimeIdentifiers (suppressing all nested RID Pack batches).
        eval_result = subprocess.run(
            [
                "dotnet", "msbuild", str(REPO / compiler_pack_proj), "-nologo",
                "-getProperty:GsharpCompilerPackRuntimeIdentifiers",
                stage2.msbuild_property_arg(
                    "GsharpCompilerPackRuntimeIdentifiers",
                    compiler_pack_props["GsharpCompilerPackRuntimeIdentifiers"]),
                "-nodeReuse:false",
            ],
            cwd=REPO, text=True, capture_output=True,
            env={**os.environ, "MSBUILDDISABLENODEREUSE": "1",
                 "DOTNET_CLI_DO_NOT_USE_MSBUILD_SERVER": "1"},
        )
        self.assertEqual(0, eval_result.returncode, eval_result.stdout + eval_result.stderr)
        self.assertEqual("", eval_result.stdout.strip())
        # Without the override, the project evaluates a non-empty RID list (witness).
        default_eval = subprocess.run(
            [
                "dotnet", "msbuild", str(REPO / compiler_pack_proj), "-nologo",
                "-getProperty:GsharpCompilerPackRuntimeIdentifiers",
                "-nodeReuse:false",
            ],
            cwd=REPO, text=True, capture_output=True,
            env={**os.environ, "MSBUILDDISABLENODEREUSE": "1",
                 "DOTNET_CLI_DO_NOT_USE_MSBUILD_SERVER": "1"},
        )
        self.assertEqual(0, default_eval.returncode, default_eval.stdout + default_eval.stderr)
        self.assertIn("linux-x64", default_eval.stdout.strip())


if __name__ == "__main__":
    unittest.main()
