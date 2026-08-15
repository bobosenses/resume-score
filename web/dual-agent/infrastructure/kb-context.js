'use strict';

function ids(value) {
    if (Array.isArray(value)) return value.map(String).filter(Boolean);
    if (!value) return [];
    try {
        var parsed = JSON.parse(value);
        if (Array.isArray(parsed)) return parsed.map(String).filter(Boolean);
    } catch (_) {}
    return String(value).split(/[,，;；\s]+/).map(function(item) { return item.trim(); }).filter(Boolean);
}

async function buildKbContext(pool, config, acceptedProducts, acceptedFunctions) {
    var dimensions = config.dimensions || {};
    var industryIds = ids((dimensions.industry || {}).acceptedNodeIds);
    var industries = [];
    if (industryIds.length) {
        var [industryRows] = await pool.query(
            'SELECT id,name,code,description FROM industry WHERE id IN (?)', [industryIds],
        );
        var found = new Set(industryRows.map(function(item) { return String(item.id); }));
        var missing = industryIds.filter(function(id) { return !found.has(id); });
        if (missing.length) throw new Error('kbContext缺少正式行业节点: ' + missing.join(','));
        industries = industryRows.map(function(item) {
            return { id: String(item.id), name: item.name, code: item.code, description: item.description };
        });
    }
    var productIds = ids((dimensions.product || {}).acceptedNodeIds);
    var functionIds = ids((dimensions.function || {}).acceptedNodeIds);
    var productFound = new Set((acceptedProducts || []).map(function(item) { return String(item.id); }));
    var functionFound = new Set((acceptedFunctions || []).map(function(item) { return String(item.id); }));
    var missingProducts = productIds.filter(function(id) { return !productFound.has(id); });
    var missingFunctions = functionIds.filter(function(id) { return !functionFound.has(id); });
    if (missingProducts.length || missingFunctions.length) {
        throw new Error('kbContext缺少正式节点: products=' + missingProducts.join(',')
            + ' functions=' + missingFunctions.join(','));
    }
    var products = (acceptedProducts || []).map(function(item) {
            return { id: String(item.id), name: item.name, parent: item.category || null };
        });
    var functions = (acceptedFunctions || []).map(function(item) {
            return { id: String(item.id), name: item.name, parent: item.function_level1 || null };
        });
    var knownIds = new Set(products.concat(functions, industries).map(function(item) { return String(item.id); }));
    var rawRelations = Array.isArray(config.allowedRelations) ? config.allowedRelations : [];
    var allowedRelations = rawRelations.filter(function(relation) {
        return relation && knownIds.has(String(relation.from)) && knownIds.has(String(relation.to))
            && ['allowed_adjacent', 'parent_only', 'sibling_l2'].includes(String(relation.type));
    });
    if (allowedRelations.length !== rawRelations.length) throw new Error('kbContext包含无效关系');
    return {
        products: products,
        functions: functions,
        industries: industries,
        allowedRelations: allowedRelations,
    };
}

module.exports = { buildKbContext, ids };
