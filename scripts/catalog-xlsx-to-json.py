#!/usr/bin/env python3
"""Build the deterministic Nissomarket catalog import manifest from clean XLSX.

The converter is deliberately offline and read-only with respect to the source
workbook. It preserves raw GTIN text, exact monetary values, and only applies
explicit, reviewed unit overrides from a separate JSON file.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import sys
from decimal import Decimal, InvalidOperation
from pathlib import Path

EXPECTED_COUNT = 1096
EXPECTED_EXCLUDED = 15

CATEGORY_CODES = {
    "Овощи, фрукты, зелень": "produce",
    "Молоко, сыр, яйца": "dairy",
    "Мясо, птица, фарш": "meat",
    "Рыба и морепродукты": "fish",
    "Колбасы, сосиски, деликатесы": "sausages",
    "Хлеб и выпечка": "bakery",
    "Готовая еда и кулинария": "ready_meals",
    "Замороженные продукты": "frozen",
    "Напитки": "drinks",
    "Бакалея": "pantry",
    "Консервы, соусы, кетчупы": "canned",
    "Чай, кофе, какао": "tea_coffee",
    "Сладости, снеки, чипсы": "sweets",
    "Здоровое питание (ЗОЖ / ПП)": "healthy",
    "Детские товары и питание": "kids",
    "Бытовая химия и товары для дома": "household",
}
VALID_UNITS = {"piece", "kilogram", "litre", "package"}


def fail(message: str) -> "NoReturn":
    print(f"ERROR: {message}", file=sys.stderr)
    raise SystemExit(2)


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def cell_text(value, *, label: str) -> str:
    if value is None:
        return ""
    if isinstance(value, bool):
        fail(f"{label}: boolean is not valid text")
    if isinstance(value, str):
        return value
    if isinstance(value, int):
        return str(value)
    if isinstance(value, float):
        if value.is_integer():
            return str(int(value))
        fail(f"{label}: non-integer numeric value {value!r}")
    fail(f"{label}: unsupported value type {type(value).__name__}")


def exact_decimal(value, *, label: str) -> Decimal:
    if value is None or value == "":
        fail(f"{label}: missing monetary value")
    if isinstance(value, bool):
        fail(f"{label}: boolean is not a monetary value")
    try:
        parsed = Decimal(str(value))
    except (InvalidOperation, ValueError):
        fail(f"{label}: invalid monetary value {value!r}")
    if not parsed.is_finite():
        fail(f"{label}: non-finite monetary value")
    if parsed < 0:
        fail(f"{label}: negative monetary value {value!r}")
    # Do not round. The source catalog is expected to contain at most 2 decimal
    # places for money; any finer value must be reviewed instead of normalized.
    if parsed != parsed.quantize(Decimal("0.01")):
        fail(f"{label}: more than 2 decimal places ({value!r})")
    return parsed.quantize(Decimal("0.01"))


def decimal_string(value: Decimal) -> str:
    return format(value, ".2f")


def gtin_valid(value: str) -> bool:
    if not isinstance(value, str) or not value.isascii() or not value.isdigit():
        return False
    length = len(value)
    if length not in (8, 12, 13):
        return False
    digits = [int(char) for char in value]
    body_length = length - 1
    total = sum(
        digit * (3 if (body_length - 1 - index) % 2 == 0 else 1)
        for index, digit in enumerate(digits[:-1])
    )
    return (10 - total % 10) % 10 == digits[-1]


def gtin13_valid(value: str) -> bool:
    return isinstance(value, str) and len(value) == 13 and value.isascii() and value.isdigit() and gtin_valid(value)


def read_overrides(path: Path) -> list[dict]:
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError:
        fail(f"override file not found: {path}")
    except json.JSONDecodeError as exc:
        fail(f"invalid override JSON {path}: {exc}")
    overrides = data.get("overrides") if isinstance(data, dict) else None
    if not isinstance(overrides, list):
        fail("override file must contain an 'overrides' array")
    for index, override in enumerate(overrides, 1):
        if not isinstance(override, dict):
            fail(f"override #{index} must be an object")
        if not isinstance(override.get("excelRow"), int) or override["excelRow"] < 2:
            fail(f"override #{index} has an invalid excelRow")
        if not isinstance(override.get("name"), str) or not override["name"]:
            fail(f"override #{index} has an invalid name")
        if override.get("field") != "saleUnit":
            fail(f"override #{index}: only saleUnit overrides are supported")
        if override.get("value") not in VALID_UNITS:
            fail(f"override #{index}: invalid saleUnit {override.get('value')!r}")
    return overrides


def read_excluded(wb) -> list[dict]:
    if "Исключённые товары" not in wb.sheetnames:
        fail("worksheet 'Исключённые товары' is required")
    ws = wb["Исключённые товары"]
    header = [cell.value for cell in ws[1]]
    try:
        name_col = header.index("Название") + 1
        barcode_col = header.index("FLD_SKOD") + 1
    except ValueError:
        fail("excluded sheet has an unexpected header")
    excluded = []
    for row in ws.iter_rows(min_row=2, values_only=True):
        name = cell_text(row[name_col - 1], label="excluded name")
        barcode = cell_text(row[barcode_col - 1], label="excluded barcode")
        if not name and not barcode:
            continue
        excluded.append({"name": name, "gtin": barcode})
    if len(excluded) != EXPECTED_EXCLUDED:
        fail(f"expected {EXPECTED_EXCLUDED} excluded rows, found {len(excluded)}")
    return excluded


def read_items(wb, overrides: list[dict]) -> tuple[list[dict], dict]:
    sheet_name = "Черновик каталога"
    if sheet_name not in wb.sheetnames:
        fail(f"worksheet '{sheet_name}' is required")
    ws = wb[sheet_name]
    header = [cell.value for cell in ws[1]]
    required = [
        "Название RU", "Название KZ", "Категория", "Единица продажи",
        "Закупочная цена (исходная)", "Розничная цена (исходная)", "Штрихкод",
        "Начальный остаток", "Страховой запас", "Главное фото", "Статус товара",
    ]
    positions = {}
    for column in required:
        if column not in header:
            fail(f"missing required column: {column}")
        positions[column] = header.index(column) + 1

    overrides_by_row = {}
    for override in overrides:
        row_number = override["excelRow"]
        if row_number in overrides_by_row:
            fail(f"duplicate override for Excel row {row_number}")
        overrides_by_row[row_number] = override

    items = []
    warnings = {"gtin_invalid": 0, "gtin_duplicate": 0, "cost_zero": 0, "cost_above_price": 0, "duplicate_names": 0}
    seen_names = {}
    seen_barcodes = {}
    for excel_row in range(2, ws.max_row + 1):
        values = [ws.cell(excel_row, column).value for column in range(1, ws.max_column + 1)]
        if all(value is None or (isinstance(value, str) and value.strip() == "") for value in values):
            continue
        def col(name):
            return ws.cell(excel_row, positions[name]).value

        name = cell_text(col("Название RU"), label=f"row {excel_row} name").strip()
        if not name:
            fail(f"row {excel_row}: empty name")
        if len(name) > 200:
            fail(f"row {excel_row}: name longer than 200 characters")

        name_kz = cell_text(col("Название KZ"), label=f"row {excel_row} nameKz").strip()
        raw_category = cell_text(col("Категория"), label=f"row {excel_row} category").strip()
        if raw_category not in CATEGORY_CODES:
            fail(f"row {excel_row}: unknown category {raw_category!r}")
        category = CATEGORY_CODES[raw_category]

        source_unit = cell_text(col("Единица продажи"), label=f"row {excel_row} saleUnit").strip()
        override = overrides_by_row.get(excel_row)
        if override:
            if override["name"] != name:
                fail(f"row {excel_row}: override name mismatch ({override['name']!r} != {name!r})")
            sale_unit = override["value"]
        else:
            sale_unit = source_unit
        if sale_unit not in VALID_UNITS:
            fail(f"row {excel_row}: invalid saleUnit {sale_unit!r} (manual review required)")

        price = exact_decimal(col("Розничная цена (исходная)"), label=f"row {excel_row} retail price")
        cost = exact_decimal(col("Закупочная цена (исходная)"), label=f"row {excel_row} cost price")
        gtin = cell_text(col("Штрихкод"), label=f"row {excel_row} gtin")
        if gtin == "":
            warnings["gtin_invalid"] += 1
        elif not gtin_valid(gtin):
            warnings["gtin_invalid"] += 1
        if gtin:
            if gtin in seen_barcodes:
                warnings["gtin_duplicate"] += 1
            seen_barcodes[gtin] = seen_barcodes.get(gtin, 0) + 1
        if cost == 0:
            warnings["cost_zero"] += 1
        if cost > price:
            warnings["cost_above_price"] += 1
        key_name = name.casefold()
        if key_name in seen_names:
            warnings["duplicate_names"] += 1
        seen_names[key_name] = seen_names.get(key_name, 0) + 1

        status = cell_text(col("Статус товара"), label=f"row {excel_row} status").strip()
        if status != "draft":
            fail(f"row {excel_row}: expected status draft, got {status!r}")

        # Product-only import: refuse non-empty media/stock source columns rather
        # than silently dropping values that were not verified.
        for source_column in ("Начальный остаток", "Страховой запас", "Главное фото"):
            raw = col(source_column)
            if raw is not None and not (isinstance(raw, str) and raw.strip() == ""):
                fail(f"row {excel_row}: source column {source_column!r} is not empty")

        items.append({
            "importKey": f"nsk-clean-{len(items) + 1:04d}",
            "sourceRow": excel_row,
            "name": name,
            "nameKz": name_kz,
            "category": category,
            "saleUnit": sale_unit,
            "price": decimal_string(price),
            "costPrice": decimal_string(cost),
            "gtin": gtin,
            "status": "draft",
        })

    applied_overrides = [override for row, override in overrides_by_row.items() if row <= ws.max_row]
    for override in overrides:
        row_number = override["excelRow"]
        if row_number not in {item["sourceRow"] for item in items}:
            fail(f"override row does not exist or was not imported: {row_number}")
    return items, {"warnings": warnings, "overrides": len(applied_overrides)}


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--input", required=True, help="Path to Nissomarket_catalog_clean.xlsx")
    parser.add_argument("--output", required=True, help="Path to the JSON import manifest")
    parser.add_argument(
        "--overrides",
        default=str(Path(__file__).with_name("catalog-import-overrides.json")),
        help="Reviewed unit-override JSON (default: alongside this script)",
    )
    parser.add_argument("--expected-count", type=int, default=EXPECTED_COUNT)
    args = parser.parse_args()

    input_path = Path(args.input)
    if not input_path.is_file():
        fail(f"input file not found: {input_path}")
    overrides = read_overrides(Path(args.overrides))
    try:
        from openpyxl import load_workbook
    except ImportError as exc:
        fail(f"openpyxl is required to read XLSX input: {exc}")
    try:
        wb = load_workbook(input_path, data_only=True)
    except Exception as exc:  # noqa: BLE001 - report a concise conversion error
        fail(f"could not open workbook: {exc}")
    try:
        excluded = read_excluded(wb)
        items, metadata = read_items(wb, overrides)
    finally:
        wb.close()

    if len(items) != args.expected_count:
        fail(f"expected {args.expected_count} import rows, found {len(items)}")
    excluded_keys = {(row["name"], row["gtin"]) for row in excluded}
    overlaps = [item for item in items if (item["name"], item["gtin"]) in excluded_keys]
    if overlaps:
        fail(f"excluded rows overlap import rows: {overlaps[0]['importKey']}")

    manifest = {
        "format": "nissomarket-catalog-import",
        "version": 1,
        "source": {
            "file": input_path.name,
            "sheet": "Черновик каталога",
            "sha256": sha256_file(input_path),
            "expectedCount": args.expected_count,
            "excludedCount": len(excluded),
        },
        "excluded": excluded,
        "items": items,
        "conversion": metadata,
    }
    output_path = Path(args.output)
    output_path.parent.mkdir(parents=True, exist_ok=True)
    temp_path = output_path.with_name(output_path.name + ".tmp")
    temp_path.write_text(json.dumps(manifest, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    os.replace(temp_path, output_path)
    print(json.dumps({
        "output": str(output_path),
        "items": len(items),
        "excluded": len(excluded),
        "overrides": metadata["overrides"],
        "warnings": metadata["warnings"],
    }, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
