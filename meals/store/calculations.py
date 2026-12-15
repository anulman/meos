"""Named projections for the imported planner (not a general Airtable engine)."""
from datetime import datetime, timezone


DROPPED = {"Dropped", "cancelled / dropped"}
LEFTOVER_FROM = "Leftover From"


def menu_incomplete(fields):
    return fields.get("Status") not in DROPPED | {"Eaten"}


def leftover_source(fields):
    return (fields.get("Yield Leftovers?") is True and bool(fields.get("Date"))
            and fields.get("Status") not in DROPPED)


def valid_leftover_source(source, meal):
    return leftover_source(source) and bool(meal.get("Date")) and source["Date"] <= meal["Date"]


def project(schema, records, today=None):
    today = (today or datetime.now(timezone.utc).date()).isoformat()
    by_name = {t["name"]: {rid: row["fields"] for rid, row in records[t["id"]].items()} for t in schema}
    menu, recipes, uses, inventory = (by_name.get(n, {}) for n in ("Menu", "Recipes", "Ingredient Uses", "Inventory"))

    def linked(row, name, target):
        return [target[rid] for rid in row.get(name, []) if rid in target]

    def values(rows, field):
        return [row[field] for row in rows if field in row]

    def put(row, field, value):
        if value is None:
            row.pop(field, None)
        else:
            row[field] = value

    for row in menu.values():
        if "Leftovers" in row.get("Tags", []) and row.get(LEFTOVER_FROM):
            source = row
            seen = set()
            while "Leftovers" in source.get("Tags", []) and source.get(LEFTOVER_FROM) in menu:
                parent = source[LEFTOVER_FROM]
                if parent in seen:
                    break
                seen.add(parent)
                source = menu[parent]
            row["Name"] = "LEFTOVER: " + (source.get("Name") or "Unnamed")
        components = linked(row, "Component Recipes", recipes)
        yields = values(components, "Yield (servings)")
        put(row, "URL", values(components, "Source") or None)
        put(row, "Recipe Yield", yields or None)
        servings = row.get("Servings Required")
        if row.get("Status") in (None, "", "planned", "Purchased"):
            if row.get("Yield Leftovers?"):
                servings = max([servings or 0, *yields])
        else:
            servings = None
        put(row, "Shop for yield", servings)
        when = row.get("Date")
        put(row, "Is Today or Later?", when if when and when >= today else None)

    def repeats_leftover_recipe(meal, recipe_id):
        source = menu.get(meal.get(LEFTOVER_FROM))
        return (source is not None and source is not meal and valid_leftover_source(source, meal)
                and recipe_id in source.get("Component Recipes", []))

    for recipe_id, row in recipes.items():
        meals = linked(row, "Meal Plan", menu)
        put(row, "Dates Cooked", values(meals, "Date") or None)
        put(row, "Times Cooked", len(meals))
        shopping_meals = [
            meal for meal in meals
            if meal.get("Is Today or Later?") and (meal.get("Shop for yield") or 0) > 0
            and not repeats_leftover_recipe(meal, recipe_id)
        ]
        put(row, "Next Cooked", min(values(shopping_meals, "Is Today or Later?"), default=None))
        servings = sum(values(shopping_meals, "Shop for yield"))
        put(row, "Servings Required", servings)
        size = row.get("Yield (servings)")
        put(row, "Scale Factor for Pars", servings / size if servings and size else None)

    for row in uses.values():
        linked_recipes = linked(row, "Recipes", recipes)
        scales = values(linked_recipes, "Scale Factor for Pars")
        dates = values([r for r in linked_recipes if r.get("Scale Factor for Pars")], "Next Cooked")
        scale = sum(scales)
        put(row, "Scale Factor", scale if scales else None)
        put(row, "Next Used", min(dates, default=None))
        needed = bool(dates and scale > 0)
        names = ", ".join(values(linked(row, "Ingredient", inventory), "Name"))
        quantity = row.get("Quantity", 0)
        upper = row.get("Max Range", 0)
        unit = row.get("Unit")
        amount = ((f"{quantity * scale:.15g} " if quantity > 0 else "")
                  + (f"- {upper * scale:.15g} " if upper else "")
                  + (f"{unit} " if unit else "") + names)
        put(row, "What's Needed", amount if needed else None)
        put(row, "Prep (Current Plan)", row.get("Preparation") if needed else None)
        put(row, "Notes (Current Plan)", row.get("Notes") if needed else None)

    for row in inventory.values():
        ingredients = linked(row, "Ingredient Uses", uses)
        put(row, "Next Used", min(values(ingredients, "Next Used"), default=None))
        put(row, "Amounts Required", values(ingredients, "What's Needed"))
        put(row, "Preparation Rollup (from Ingredient Uses)", list(dict.fromkeys(i.get("Prep (Current Plan)") for i in ingredients)))
        put(row, "Notes Rollup (from Ingredient Uses)", list(dict.fromkeys(i.get("Notes (Current Plan)") for i in ingredients)))
        put(row, "Used In", ", ".join(
            recipes[rid].get("Name", "")
            for item in ingredients if item.get("Next Used")
            for rid in item.get("Recipes", []) if rid in recipes) or None)
        put(row, "Recipes", [rid for item in ingredients for rid in item.get("Recipes", [])] or None)


def matches(table, view, fields, original):
    if (table, view) in {("Menu", "Calendar"), ("Recipes", "Grid view"),
                        ("Recipes", "Never Cooked"), ("Recipes", "Popular"),
                        ("Ingredient Uses", "Grid view"), ("Ingredient Uses", "PREP LIST"),
                        ("Inventory", "Grid view")}:
        return True
    if (table, view) == ("Menu", "Relevant"):
        return menu_incomplete(fields)
    if (table, view) == ("Menu", "Grid view"):
        return fields.get("Status") != "Eaten"
    if (table, view) == ("Ingredient Uses", "Data Entry"):
        return not fields.get("Ingredient")
    if (table, view) == ("Menu", "Upcoming"):
        return bool(fields.get("Is Today or Later?"))
    if (table, view) == ("Recipes", "TO BUY"):
        return bool(fields.get("Next Cooked") and fields.get("Scale Factor for Pars"))
    if (table, view) == ("Ingredient Uses", "SHOPPING LIST"):
        return bool(fields.get("What's Needed"))
    if table == "Inventory":
        if view in {"Shopping List by Supplier", "Shopping List by Date"}:
            return bool(fields.get("Amounts Required") and not fields.get("In Inventory?"))
        if view == "Planned Inventory":
            return bool(fields.get("Amounts Required") and fields.get("In Inventory?"))
    return original
