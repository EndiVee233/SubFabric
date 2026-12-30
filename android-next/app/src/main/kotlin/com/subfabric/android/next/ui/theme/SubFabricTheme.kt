package com.subfabric.android.next.ui.theme

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.ColorScheme
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Shapes
import androidx.compose.material3.darkColorScheme
import androidx.compose.material3.lightColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.Immutable
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.unit.dp

/** 与 HarmonyOS HomeTokens.ets 1:1 同源的双主题玻璃态令牌（seed #4C8DFF）。 */
@Immutable
data class SubFabricPalette(
    val isLight: Boolean,
    val base: Color,
    val glassFill: Color,
    val glassFillStrong: Color,
    val cardFill: Color,
    val cueCardFill: Color,
    val innerFill: Color,
    val panelFill: Color,
    val glassEdge: Color,
    val accentGlass: Color,
    val accentEdge: Color,
    val primary: Color,
    val primaryGlow: Color,
    val onPrimary: Color,
    val tertiary: Color,
    val tertiaryGlass: Color,
    val text: Color,
    val textDim: Color,
    val textFaint: Color,
    val success: Color,
    val successGlass: Color,
    val danger: Color,
    val dangerGlass: Color,
    val dangerEdge: Color,
    val shadow: Color,
    val shadowSoft: Color,
    val buttonShadow: Color,
    val scrim: Color,
)

private val LightPalette = SubFabricPalette(
    isLight = true,
    base = Color(0xFFF2F5FA),
    glassFill = Color(0xB8FFFFFF),
    glassFillStrong = Color(0xE0FFFFFF),
    cardFill = Color(0xCCFFFFFF),
    cueCardFill = Color(0xCCFFFFFF),
    innerFill = Color(0x0D0A0E15),
    panelFill = Color(0xF2FFFFFF),
    glassEdge = Color(0x26000000),
    accentGlass = Color(0x262F6FE0),
    accentEdge = Color(0x4D2F6FE0),
    primary = Color(0xFF2F6FE0),
    primaryGlow = Color(0x332F6FE0),
    onPrimary = Color(0xFFFFFFFF),
    tertiary = Color(0xFF6B5BD2),
    tertiaryGlass = Color(0x1F6B5BD2),
    text = Color(0xFF172033),
    textDim = Color(0xFF4E5C70),
    textFaint = Color(0xFF7C8797),
    success = Color(0xFF12805C),
    successGlass = Color(0x1F12805C),
    danger = Color(0xFFD14343),
    dangerGlass = Color(0x26D14343),
    dangerEdge = Color(0x4DD14343),
    shadow = Color(0x26000000),
    shadowSoft = Color(0x1A000000),
    buttonShadow = Color(0x1F2F6FE0),
    scrim = Color(0x66000000),
)

private val DarkPalette = SubFabricPalette(
    isLight = false,
    base = Color(0xFF0A0E15),
    glassFill = Color(0x14FFFFFF),
    glassFillStrong = Color(0x26FFFFFF),
    cardFill = Color(0x14FFFFFF),
    cueCardFill = Color(0x520A0E15),
    innerFill = Color(0x14FFFFFF),
    panelFill = Color(0xF0161D26),
    glassEdge = Color(0x30FFFFFF),
    accentGlass = Color(0x385F9BFF),
    accentEdge = Color(0x668FBAFF),
    primary = Color(0xFF8FBAFF),
    primaryGlow = Color(0x667FAEFF),
    onPrimary = Color(0xFF0A0E15),
    tertiary = Color(0xFFC9BDFF),
    tertiaryGlass = Color(0x37C9BDFF),
    text = Color(0xFFF2F5FA),
    textDim = Color(0xFFB4BFD1),
    textFaint = Color(0xFF8E9AAF),
    success = Color(0xFF5FE0AE),
    successGlass = Color(0x225FE0AE),
    danger = Color(0xFFFF8080),
    dangerGlass = Color(0x33FF6B6B),
    dangerEdge = Color(0x4DFF8080),
    shadow = Color(0x66000000),
    shadowSoft = Color(0x3D000000),
    buttonShadow = Color(0x33FFFFFF),
    scrim = Color(0xCC000000),
)

private val LocalSubFabricPalette = staticCompositionLocalOf { DarkPalette }

val LocalSfColors: SubFabricPalette
    @Composable get() = LocalSubFabricPalette.current

enum class ThemeMode(val label: String) {
    SYSTEM("跟随系统"),
    LIGHT("浅色"),
    DARK("深色"),
}

private fun toColorScheme(p: SubFabricPalette): ColorScheme = if (p.isLight) {
    lightColorScheme(
        primary = p.primary,
        onPrimary = p.onPrimary,
        primaryContainer = p.accentGlass,
        onPrimaryContainer = p.primary,
        secondary = p.tertiary,
        secondaryContainer = p.tertiaryGlass,
        background = p.base,
        onBackground = p.text,
        surface = p.panelFill,
        onSurface = p.text,
        surfaceVariant = p.innerFill,
        onSurfaceVariant = p.textDim,
        outline = p.glassEdge,
        error = p.danger,
        errorContainer = p.dangerGlass,
    )
} else {
    darkColorScheme(
        primary = p.primary,
        onPrimary = p.onPrimary,
        primaryContainer = p.accentGlass,
        onPrimaryContainer = p.primary,
        secondary = p.tertiary,
        secondaryContainer = p.tertiaryGlass,
        background = p.base,
        onBackground = p.text,
        surface = p.panelFill,
        onSurface = p.text,
        surfaceVariant = p.innerFill,
        onSurfaceVariant = p.textDim,
        outline = p.glassEdge,
        error = p.danger,
        errorContainer = p.dangerGlass,
    )
}

private val SubFabricShapes = Shapes(
    small = RoundedCornerShape(12.dp),
    medium = RoundedCornerShape(20.dp),
    large = RoundedCornerShape(28.dp),
)

@Composable
fun SubFabricTheme(
    mode: ThemeMode = ThemeMode.SYSTEM,
    content: @Composable () -> Unit,
) {
    val isDark = when (mode) {
        ThemeMode.SYSTEM -> isSystemInDarkTheme()
        ThemeMode.LIGHT -> false
        ThemeMode.DARK -> true
    }
    val palette = if (isDark) DarkPalette else LightPalette
    CompositionLocalProvider(LocalSubFabricPalette provides palette) {
        MaterialTheme(
            colorScheme = toColorScheme(palette),
            shapes = SubFabricShapes,
            content = content,
        )
    }
}

fun sfBorder(palette: SubFabricPalette, selected: Boolean = false, danger: Boolean = false): BorderStroke =
    BorderStroke(
        width = if (selected) 1.25.dp else 1.dp,
        color = when {
            danger -> palette.dangerEdge
            selected -> palette.accentEdge
            else -> palette.glassEdge
        },
    )
