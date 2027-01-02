<?php

declare(strict_types=1);

/** The board's settings: the config file if there is one, the environment over it. */
function board_config(): array
{
    $config = [
        'api' => getenv('TURNOVER_API') ?: 'https://turnover-alpha.vercel.app',
        'title' => '',
        'refresh' => 60,
        'timeout' => 5.0,
        'timezone' => 'Africa/Johannesburg',
        // The name a decision settled from the board is recorded under.
        'desk' => 'Front desk',
    ];
    $file = dirname(__DIR__) . '/config.php';
    if (is_file($file)) {
        $loaded = require $file;
        if (is_array($loaded)) {
            $config = array_merge($config, $loaded);
        }
    }

    return $config;
}
