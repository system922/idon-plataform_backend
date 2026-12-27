function roundQuantity(value) {
  return Math.round((value + Number.EPSILON) * 1000) / 1000;
}

export async function getProductionRequirements(dbQuery, schema, recipeId, outputQuantity) {
  const recipeCache = new Map();
  const requirements = new Map();

  const loadRecipe = async id => {
    if (recipeCache.has(id)) return recipeCache.get(id);

    const recipeResult = await dbQuery(
      `SELECT id, yield_qty
       FROM "${schema}".recipes
       WHERE id = $1 AND is_active = TRUE
       FOR SHARE`,
      [id]
    );
    if (!recipeResult.rows.length || Number(recipeResult.rows[0].yield_qty) <= 0) {
      throw new Error(`La receta ${id} no existe, está inactiva o tiene un rendimiento inválido`);
    }

    const ingredientResult = await dbQuery(
      `SELECT
         ri.raw_material_id,
         ri.quantity,
         ri.conversion_factor,
         rm.name AS raw_material_name,
         rm.is_composite,
         rm.recipe_id AS sub_recipe_id,
         rm.is_active
       FROM "${schema}".recipe_ingredients ri
       JOIN "${schema}".raw_materials rm ON rm.id = ri.raw_material_id
       WHERE ri.recipe_id = $1
       ORDER BY ri.id
       FOR SHARE OF ri, rm`,
      [id]
    );
    if (!ingredientResult.rows.length) {
      throw new Error(`La receta ${id} no contiene ingredientes`);
    }

    const recipe = { ...recipeResult.rows[0], ingredients: ingredientResult.rows };
    recipeCache.set(id, recipe);
    return recipe;
  };

  const expand = async (id, requestedOutput, path) => {
    if (path.has(id)) {
      throw new Error(`Ciclo detectado en la receta ${id}`);
    }
    const recipe = await loadRecipe(id);
    const batchMultiplier = requestedOutput / Number(recipe.yield_qty);
    if (!Number.isFinite(batchMultiplier) || batchMultiplier <= 0) {
      throw new Error(`Cantidad de producción inválida para la receta ${id}`);
    }

    const nextPath = new Set(path);
    nextPath.add(id);
    for (const ingredient of recipe.ingredients) {
      if (ingredient.is_active !== true) {
        throw new Error(`La materia prima ${ingredient.raw_material_name} está inactiva`);
      }

      const recipeUnitQuantity = Number(ingredient.quantity) * batchMultiplier;
      const conversionFactor = ingredient.conversion_factor == null
        ? 1
        : Number(ingredient.conversion_factor);
      if (!Number.isFinite(recipeUnitQuantity) || recipeUnitQuantity <= 0 ||
          !Number.isFinite(conversionFactor) || conversionFactor <= 0) {
        throw new Error(`Cantidad o conversión inválida para ${ingredient.raw_material_name}`);
      }
      const materialQuantity = recipeUnitQuantity / conversionFactor;

      if (ingredient.is_composite && ingredient.sub_recipe_id) {
        await expand(ingredient.sub_recipe_id, materialQuantity, nextPath);
      } else {
        const quantity = roundQuantity(materialQuantity);
        const existing = requirements.get(ingredient.raw_material_id);
        if (existing) {
          existing.quantity = roundQuantity(existing.quantity + quantity);
        } else {
          requirements.set(ingredient.raw_material_id, {
            raw_material_id: ingredient.raw_material_id,
            raw_material_name: ingredient.raw_material_name,
            quantity,
            source_recipe_id: id
          });
        }
      }
    }
  };

  await expand(recipeId, outputQuantity, new Set());
  return [...requirements.values()];
}
