#!/bin/sh
# Copyright (c) 2026 SlewCityIndustries
# Licensed under the MIT License. See LICENSE file in the project root.
#
# The image unpacks Roundcube at every start and then runs this, in Roundcube's folder. Our own plugins cannot be mounted
# there directly: the folder has to be empty before.
set -e
rm -rf plugins/multiselect
cp -R /opt/multiselect plugins/multiselect
